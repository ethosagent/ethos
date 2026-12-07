import { randomBytes, randomUUID } from 'node:crypto';
import {
  createServer as createHttpServer,
  type IncomingMessage,
  type ServerResponse,
} from 'node:http';
import type { Socket } from 'node:net';
import { createInterface } from 'node:readline';
import type { Readable, Writable } from 'node:stream';
import type { AgentMesh, MeshEntry } from '@ethosagent/agent-mesh';
import { forkSession } from '@ethosagent/core';
import type { PendingNotifyQueue } from '@ethosagent/notify-queue';
import { SessionLane } from '@ethosagent/session-lane';
import { credentialInstruction } from '@ethosagent/surface-kit';
import type { McpServerConfig, McpSessionView } from '@ethosagent/tools-mcp';
import type { JobStore, Logger, SessionStore, TurnAudience } from '@ethosagent/types';
import { answerSuffix } from '@ethosagent/types';
import { type WebSocket, WebSocketServer } from 'ws';
import { type AcpMissionsPort, handleMissionsRpc } from './missions';
import { renderNotifyPrompt } from './notify-prompt';

export type { AcpMissionsPort } from './missions';

/** Maximum number of concurrent MCP session views. */
const MAX_ACP_SESSIONS = 100;

// ---------------------------------------------------------------------------
// Local types — the runner is structural, not core's AgentLoop (core is a
// dependency only for the shared `forkSession`)
// ---------------------------------------------------------------------------

const noopLogger: Logger = {
  debug() {},
  info() {},
  warn() {},
  error() {},
  child() {
    return noopLogger;
  },
};

type AgentEvent = { type: string } & Record<string, unknown>;

/**
 * openclaw-9.5 item 1 — ACP has no masked input, so a turn refused pre-turn
 * for a missing plugin credential answers with the one-line instruction that
 * names `ethos plugin credentials <id> --set <KEY>` (`credentialInstruction`
 * in @ethosagent/surface-kit), and the turn ends there; the editor resends
 * once the operator has set it. The event carries no value, so neither does
 * the answer. `null` for every other event. Pinned by
 * `__tests__/credential-required.test.ts`.
 */
function credentialRefusalText(event: AgentEvent): string | null {
  if (event.type !== 'credential_required') return null;
  const { pluginId, credentialKey, label } = event;
  if (typeof pluginId !== 'string' || typeof credentialKey !== 'string') return null;
  return credentialInstruction({
    pluginId,
    credentialKey,
    label: typeof label === 'string' ? label : credentialKey,
  });
}

interface RunOptions {
  sessionKey?: string;
  personalityId?: string;
  abortSignal?: AbortSignal;
  /** openclaw-9.5 item 1 — always true here: see `credentialRefusalText`. */
  credentialPrompt?: boolean;
  /** `RunOptions.roomAudience` (plan personality-memory-boundary G1). */
  roomAudience?: TurnAudience;
  /**
   * MESH-TAINT — set when the `prompt` params carry `untrustedOrigin: true`,
   * sent by a mesh tool whose run had read untrusted content (`meshTaintParams`,
   * extensions/tools-delegation/src/index.ts). AgentLoop then starts armed
   * (`resolveRunDowngrade`). Pinned by `__tests__/mesh-taint-e2e.test.ts`.
   */
  untrustedOrigin?: boolean;
}

/** `prompt` JSON-RPC params, on every transport. */
interface PromptParams {
  sessionKey: string;
  text: string;
  personalityId?: string;
  /** MESH-TAINT — see `RunOptions.untrustedOrigin`. */
  untrustedOrigin?: boolean;
}

export interface AgentRunner {
  run(text: string, opts?: RunOptions): AsyncGenerator<AgentEvent>;
}

/**
 * Resolves the MCP allowlist for a given personality. Returns `undefined`
 * when in open mode (no filtering). Returns `string[]` patterns when the
 * personality has an explicit mcp_servers list.
 */
export type PersonalityAllowlistResolver = (
  personalityId: string | undefined,
) => string[] | undefined;

/**
 * Factory function to create a session-scoped McpSessionView.
 * Injected at construction time to avoid hard-coupling to tools-mcp internals.
 */
export type SessionViewFactory = () => McpSessionView;

// ---------------------------------------------------------------------------
// JSON-RPC 2.0 types
// ---------------------------------------------------------------------------

type Id = number | string | null;

interface Request {
  jsonrpc: '2.0';
  id?: Id;
  method: string;
  params?: unknown;
}

// ---------------------------------------------------------------------------
// AcpServer — JSON-RPC 2.0 transport over stdio, HTTP, and WebSocket
//
// Stdio protocol (existing):
//   Request:      {"jsonrpc":"2.0","id":1,"method":"...","params":{...}}\n
//   Notification: {"jsonrpc":"2.0","method":"$/stream","params":{"requestId":1,"event":{...}}}\n
//   Response:     {"jsonrpc":"2.0","id":1,"result":{...}}\n
//   Error:        {"jsonrpc":"2.0","id":1,"error":{"code":-32000,"message":"..."}}\n
//
// HTTP transport (Phase 24):
//   POST /rpc — synchronous JSON-RPC (prompt runs to completion, no streaming)
//   GET  /ws  — WebSocket with same streaming protocol as stdio
// ---------------------------------------------------------------------------

export class AcpServer {
  private readonly runner: AgentRunner;
  private readonly session: SessionStore;
  private readonly input: Readable;
  private readonly output: Writable;
  private readonly mesh: AgentMesh | undefined;
  private readonly abortControllers = new Map<Id, AbortController>();
  // tracks which sessionKeys have an active prompt
  private readonly busySessions = new Set<string>();
  /**
   * Sessions whose streamed prompt has sent its result but is still draining
   * AgentLoop's turn-end tail (F07, the streaming `prompt` in `dispatch`). The
   * session stays in `busySessions` meanwhile; a next prompt on it awaits this
   * instead of being refused, since a client that sends it after the result
   * did nothing wrong. Resolves when the drain ends; never rejects.
   */
  private readonly sessionTails = new Map<string, Promise<void>>();
  private readonly startedAt = Date.now();
  private lastTurnAt: number | null = null;

  // Phase 5 — client-provided MCP servers
  private readonly _resolveAllowlist: PersonalityAllowlistResolver | undefined;
  private readonly _createSessionView: SessionViewFactory | undefined;
  private readonly _sessionViews = new Map<string, McpSessionView>();

  /** Bearer token required for all authenticated endpoints. */
  private readonly _authToken: string;
  private readonly lane = new SessionLane();

  // Phase C — remote background spawn over the mesh RPC
  private readonly jobStore: JobStore | undefined;
  private readonly backgroundExecutor: { readonly owner: string; nudge(): void } | undefined;

  // Lane C (kanban-hooks-notify-parity, Phase 2) — passive `notify`-mode delivery.
  private readonly personalityId: string | undefined;
  private readonly teamId: string | undefined;
  private readonly notifyQueue: PendingNotifyQueue | undefined;
  private readonly logger: Logger;
  private readonly missions: AcpMissionsPort | undefined;

  constructor(config: {
    runner: AgentRunner;
    session: SessionStore;
    input?: Readable;
    output?: Writable;
    mesh?: AgentMesh;
    /** Phase 5: resolves personality MCP allowlist given a personalityId. */
    resolveAllowlist?: PersonalityAllowlistResolver;
    /** Phase 5: factory to create McpSessionView instances. */
    createSessionView?: SessionViewFactory;
    /** Optional bearer token. If omitted, a 32-byte random hex token is generated. */
    authToken?: string;
    /** Phase C: durable background job store, enables the `spawn`/`job_status` methods. */
    jobStore?: JobStore;
    // Structural — avoids depending on @ethosagent/job-runner. Only owner + nudge are needed.
    backgroundExecutor?: { readonly owner: string; nudge(): void };
    /**
     * This server's own personality identity (Lane C, kanban-hooks-notify-parity,
     * Phase 2). Every `/notify` call already targets this exact process —
     * `Dispatcher.fireDispatch` and `KanbanService.notifyAssignee` both resolve
     * host:port per-assignee via the mesh — so a passive `notify`-mode delivery
     * is written to the pending-notify queue under THIS personality's id, never
     * one read off the wire. Required (alongside `teamId` and `notifyQueue`)
     * for the passive path to have anywhere to land; absent on a solo
     * (non-team) ACP server, which then just drops that path.
     */
    personalityId?: string;
    /** Team this server belongs to. See `personalityId` above. */
    teamId?: string;
    /** Pending-notify queue writer for the passive `notify` mode (Phase 2). */
    notifyQueue?: PendingNotifyQueue;
    /**
     * Where failures with no JSON-RPC response left to carry them are reported
     * — today a turn-end tail that throws after its result was sent. Absent →
     * a no-op logger. Never stdout: in stdio mode stdout IS the protocol.
     */
    logger?: Logger;
    /** Absent → every `missions/*` method but `missions/widen` answers "not enabled". */
    missions?: AcpMissionsPort;
  }) {
    this.runner = config.runner;
    this.session = config.session;
    this.input = config.input ?? process.stdin;
    this.output = config.output ?? process.stdout;
    this.mesh = config.mesh;
    this._resolveAllowlist = config.resolveAllowlist;
    this._createSessionView = config.createSessionView;
    this._authToken = config.authToken ?? randomBytes(32).toString('hex');
    this.jobStore = config.jobStore;
    this.backgroundExecutor = config.backgroundExecutor;
    this.personalityId = config.personalityId;
    this.teamId = config.teamId;
    this.notifyQueue = config.notifyQueue;
    this.logger = config.logger ?? noopLogger;
    this.missions = config.missions;
  }

  /**
   * Writes a passive `notify`-mode delivery to the pending-notify queue
   * (Lane C, kanban-hooks-notify-parity, D6) instead of forcing a turn. A
   * no-op when the queue isn't wired (solo/non-team ACP server) — there is
   * nowhere for the notice to land, and falling back to the forced-turn path
   * would defeat the point of asking for `notify`-only delivery.
   */
  private async deliverPassiveNotify(kind: string, ref: string | undefined): Promise<void> {
    if (!this.notifyQueue || !this.teamId || !this.personalityId) return;
    await this.notifyQueue.write({
      team: this.teamId,
      assigneePersonalityId: this.personalityId,
      kind,
      ref,
    });
  }

  /** Returns the bearer token clients must present to access authenticated endpoints. */
  get token(): string {
    return this._authToken;
  }

  /**
   * Roster-constrain `spawn`'s `personalityId` (plan T1.1 / D12). Without a
   * mesh, `personalityId` was any string the caller supplied — this agent
   * would happily run a background job under a personality that has nothing
   * to do with it. When a mesh IS configured, `personalityId` — if given —
   * must belong to an agent currently registered in the SAME mesh (the mesh
   * registry IS the declared roster; a member only gets in there via the
   * existing `mesh.register()` call, same trust boundary as today). No mesh
   * configured → nothing to constrain against; behavior is unchanged (e.g.
   * standalone `ethos acp`, which is not part of the mesh threat model D12
   * targets). Returns a rejection message, or `null` when the call may proceed.
   */
  private async checkSpawnRoster(personalityId: string | undefined): Promise<string | null> {
    if (!personalityId || !this.mesh) return null;
    const roster = await this.mesh.list();
    const onRoster = roster.some((entry) => entry.personalityId === personalityId);
    if (!onRoster) {
      return `personalityId "${personalityId}" is not a member of this mesh's roster`;
    }
    return null;
  }

  get activeSessionCount(): number {
    return this.busySessions.size;
  }

  // ---------------------------------------------------------------------------
  // Stdio transport (original)
  // ---------------------------------------------------------------------------

  start(): void {
    const rl = createInterface({ input: this.input, terminal: false });
    const ownedSessionKeys = new Set<string>();
    rl.on('line', (line) => {
      const trimmed = line.trim();
      if (!trimmed) return;
      let req: Request;
      try {
        req = JSON.parse(trimmed) as Request;
      } catch {
        this.sendError(null, -32700, 'Parse error');
        return;
      }
      if (req.id !== undefined) {
        void this.dispatch(
          req,
          (msg) => this.send(msg),
          this.abortControllers,
          ownedSessionKeys,
        ).catch(() => {});
      }
    });
    rl.on('close', () => {
      void this.teardownOwnedSessions(ownedSessionKeys);
    });
  }

  // ---------------------------------------------------------------------------
  // HTTP + WebSocket transport (Phase 24)
  // ---------------------------------------------------------------------------

  startHttp(port: number): ReturnType<typeof createHttpServer> {
    const host = process.env.ETHOS_ACP_BIND_ALL === '1' ? '0.0.0.0' : '127.0.0.1';

    const httpServer = createHttpServer((req, res) => {
      void this.handleHttpRequest(req, res).catch((err) => {
        if (!res.headersSent) {
          res.writeHead(500, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: String(err) }));
        }
      });
    });

    const wss = new WebSocketServer({ noServer: true });

    httpServer.on('upgrade', (req: IncomingMessage, socket: Socket, head: Buffer) => {
      // Only handle /ws path
      if (req.url !== '/ws') {
        socket.write('HTTP/1.1 404 Not Found\r\n\r\n');
        socket.destroy();
        return;
      }

      // Origin validation — block DNS rebinding
      const origin = req.headers.origin;
      if (origin) {
        let url: URL;
        try {
          url = new URL(origin);
        } catch {
          socket.write('HTTP/1.1 403 Forbidden\r\n\r\n');
          socket.destroy();
          return;
        }
        if (url.hostname !== 'localhost' && url.hostname !== '127.0.0.1') {
          socket.write('HTTP/1.1 403 Forbidden\r\n\r\n');
          socket.destroy();
          return;
        }
      }

      // Bearer token authentication
      const authHeader = req.headers.authorization;
      if (!authHeader || authHeader !== `Bearer ${this._authToken}`) {
        socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
        socket.destroy();
        return;
      }

      wss.handleUpgrade(req, socket, head, (ws) => {
        wss.emit('connection', ws, req);
      });
    });

    wss.on('connection', (ws) => this.handleWsConnection(ws));

    httpServer.listen(port, host);
    return httpServer;
  }

  private async handleHttpRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    // Health check is unauthenticated
    if (req.method === 'GET' && (req.url === '/health' || req.url === '/healthz')) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          status: 'ok',
          uptime_s: Math.floor((Date.now() - this.startedAt) / 1000),
          active_sessions: this.busySessions.size,
          last_turn_at: this.lastTurnAt ? new Date(this.lastTurnAt).toISOString() : null,
        }),
      );
      return;
    }

    // Require bearer token for all other requests
    const authHeader = req.headers.authorization;
    if (!authHeader || authHeader !== `Bearer ${this._authToken}`) {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Unauthorized' }));
      return;
    }

    if (req.method === 'POST' && req.url === '/notify') {
      const body = await readBody(req);
      let parsed: { kind?: unknown; ref?: unknown; mode?: unknown; roomAudience?: unknown };
      try {
        parsed = JSON.parse(body) as {
          kind?: unknown;
          ref?: unknown;
          mode?: unknown;
          roomAudience?: unknown;
        };
      } catch {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Invalid JSON' }));
        return;
      }
      if (!parsed.kind || typeof parsed.kind !== 'string') {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'kind is required and must be a non-empty string' }));
        return;
      }
      const kind = parsed.kind;
      const ref = typeof parsed.ref === 'string' ? parsed.ref : undefined;

      // Lane C (kanban-hooks-notify-parity), Phase 2 — `notify` mode is a
      // passive delivery: no forced turn, no minted sessionKey. It is
      // surfaced later by the pending-notify ContextInjector at this
      // personality's own next turn (D6). `wake`/`notify+wake`/absent all
      // keep today's exact forced-turn behavior below.
      if (parsed.mode === 'notify') {
        await this.deliverPassiveNotify(kind, ref).catch(() => {});
        res.writeHead(202, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, queued: this.lane.length }));
        return;
      }

      const prompt = renderNotifyPrompt(kind, ref);
      const sessionKey = `notify:${kind}:${Date.now()}`;
      // A team dispatcher forwards a kanban task's `'shared'` stamp (plan
      // personality-memory-boundary D20, `defaultDispatchCall` in
      // @ethosagent/team-supervisor). Honoured only as `'shared'`: a request can
      // narrow this turn, never widen it. Anything else passes NO audience, so
      // core falls back to the session's own (`isSharedSession`, verification
      // round E5).
      const roomAudience = parsed.roomAudience === 'shared' ? 'shared' : undefined;
      void this.lane.enqueue(async (_signal) => {
        await this.runBlocking(prompt, sessionKey, undefined, roomAudience).catch(() => {});
      });
      res.writeHead(202, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, queued: this.lane.length }));
      return;
    }

    if (req.method !== 'POST' || req.url !== '/rpc') {
      res.writeHead(404);
      res.end();
      return;
    }

    const body = await readBody(req);
    let rpcReq: Request;
    try {
      rpcReq = JSON.parse(body) as Request;
    } catch {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          jsonrpc: '2.0',
          id: null,
          error: { code: -32700, message: 'Parse error' },
        }),
      );
      return;
    }

    // For HTTP, run blocking (no intermediate streaming)
    const response = await this.handleHttpRpc(rpcReq);
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(response));
  }

  private async handleHttpRpc(req: Request): Promise<object> {
    const id = req.id ?? null;
    try {
      const mission = await handleMissionsRpc(this.missions, req.method, req.params);
      if (mission !== null) return { jsonrpc: '2.0', id, ...mission };
      switch (req.method) {
        case 'initialize':
          return {
            jsonrpc: '2.0',
            id,
            result: {
              protocolVersion: '1.0',
              serverName: 'ethos',
              capabilities: { streaming: true },
            },
          };

        case 'new_session':
          return {
            jsonrpc: '2.0',
            id,
            result: {
              sessionKey: `acp:${randomUUID()}`,
              personalityId:
                (req.params as { personalityId?: string } | undefined)?.personalityId ?? null,
            },
          };

        case 'prompt': {
          const p = req.params as PromptParams;
          // A streamed prompt that already answered may still be draining its
          // turn — wait for it rather than refuse (see `sessionTails`).
          const tail = this.sessionTails.get(p.sessionKey);
          if (tail) await tail;
          if (this.busySessions.has(p.sessionKey)) {
            return {
              jsonrpc: '2.0',
              id,
              error: { code: -32000, message: `Session ${p.sessionKey} has a prompt in progress` },
            };
          }
          this.busySessions.add(p.sessionKey);
          try {
            const { text, turnCount } = await this.runBlocking(
              p.text,
              p.sessionKey,
              p.personalityId,
              undefined,
              p.untrustedOrigin === true,
            );
            this.lastTurnAt = Date.now();
            return { jsonrpc: '2.0', id, result: { text, turnCount } };
          } finally {
            this.busySessions.delete(p.sessionKey);
          }
        }

        case 'session/registerMcpServers': {
          const p = req.params as {
            servers: McpServerConfig[];
            personalityId?: string;
            sessionKey?: string;
          };
          const result = await this.handleRegisterMcpServers(p);
          return { jsonrpc: '2.0', id, result };
        }

        case 'session/end': {
          const p = req.params as { sessionKey: string };
          await this.handleSessionEnd(p.sessionKey);
          return { jsonrpc: '2.0', id, result: { ok: true } };
        }

        case 'mesh.register': {
          const p = req.params as Omit<MeshEntry, 'registeredAt' | 'lastHeartbeatAt'>;
          if (!this.mesh)
            return { jsonrpc: '2.0', id, error: { code: -32000, message: 'Mesh not configured' } };
          await this.mesh.register(p);
          return { jsonrpc: '2.0', id, result: { ok: true } };
        }

        case 'mesh.status':
          return {
            jsonrpc: '2.0',
            id,
            result: { agents: this.mesh ? await this.mesh.list() : [] },
          };

        case 'notify': {
          const p = req.params as { kind: string; ref?: string; mode?: string };
          if (!p.kind || typeof p.kind !== 'string') {
            return { jsonrpc: '2.0', id, error: { code: -32602, message: 'kind is required' } };
          }
          if (p.mode === 'notify') {
            await this.deliverPassiveNotify(p.kind, p.ref).catch(() => {});
            return { jsonrpc: '2.0', id, result: { ok: true, queued: this.lane.length } };
          }
          const prompt = renderNotifyPrompt(p.kind, p.ref);
          const sessionKey = `notify:${p.kind}:${Date.now()}`;
          void this.lane.enqueue(async (_signal) => {
            await this.runBlocking(prompt, sessionKey).catch(() => {});
          });
          return { jsonrpc: '2.0', id, result: { ok: true, queued: this.lane.length } };
        }

        case 'spawn': {
          if (!this.jobStore || !this.backgroundExecutor) {
            return {
              jsonrpc: '2.0',
              id,
              error: { code: -32000, message: 'Background jobs are not enabled on this agent' },
            };
          }
          const p = req.params as {
            text: string;
            personalityId?: string;
            label?: string;
            maxCostUsd?: number | null;
            roomAudience?: unknown;
          };
          if (!p.text || typeof p.text !== 'string') {
            return { jsonrpc: '2.0', id, error: { code: -32602, message: 'text is required' } };
          }
          const rosterError = await this.checkSpawnRoster(p.personalityId);
          if (rosterError) {
            return { jsonrpc: '2.0', id, error: { code: -32602, message: rosterError } };
          }
          const sk = `acp:${randomUUID()}`;
          const label = sanitizeJobLabel(p.label);
          const job = await this.jobStore.create({
            owner: this.backgroundExecutor.owner,
            parentSessionKey: sk,
            rootSessionKey: sk,
            childSessionKey: `${sk}:job`,
            depth: 0,
            prompt: p.text,
            ...(p.personalityId ? { personalityId: p.personalityId } : {}),
            ...(label ? { label } : {}),
            ...(typeof p.maxCostUsd === 'number' ? { maxCostUsd: p.maxCostUsd } : {}),
            // An ACP spawn comes from the local owner's editor client, like its
            // `acp:` turns (private by design); stamped so the row never falls to
            // the legacy origin rule (`jobRoomAudience`, extensions/job-runner).
            // A team dispatcher may forward a shared kanban task's stamp (D20);
            // only `'shared'` is honoured — a request can narrow, never widen.
            roomAudience: p.roomAudience === 'shared' ? 'shared' : 'private',
          });
          this.backgroundExecutor.nudge();
          return { jsonrpc: '2.0', id, result: { jobId: job.id, status: job.status } };
        }

        case 'job_status': {
          if (!this.jobStore) {
            return {
              jsonrpc: '2.0',
              id,
              error: { code: -32000, message: 'Background jobs are not enabled on this agent' },
            };
          }
          const p = req.params as { jobId: string };
          const job = await this.jobStore.get(p.jobId);
          if (!job) return { jsonrpc: '2.0', id, result: { found: false } };
          return {
            jsonrpc: '2.0',
            id,
            result: {
              found: true,
              status: job.status,
              summary: job.summary ?? null,
              error: job.error ?? null,
              spendUsd: job.spendUsd,
            },
          };
        }

        default:
          return {
            jsonrpc: '2.0',
            id,
            error: { code: -32601, message: `Method not found: ${req.method}` },
          };
      }
    } catch (err) {
      return {
        jsonrpc: '2.0',
        id,
        error: { code: -32000, message: err instanceof Error ? err.message : String(err) },
      };
    }
  }

  private handleWsConnection(ws: WebSocket): void {
    const send = (msg: object) => {
      if (ws.readyState === ws.OPEN) ws.send(JSON.stringify(msg));
    };
    const abortControllers = new Map<Id, AbortController>();
    const ownedSessionKeys = new Set<string>();

    ws.on('message', (data) => {
      let req: Request;
      try {
        req = JSON.parse(data.toString()) as Request;
      } catch {
        send({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } });
        return;
      }
      if (req.id !== undefined) {
        void this.dispatch(req, send, abortControllers, ownedSessionKeys).catch(() => {});
      }
    });

    ws.on('close', () => {
      for (const ac of abortControllers.values()) ac.abort();
      void this.teardownOwnedSessions(ownedSessionKeys);
    });
  }

  // ---------------------------------------------------------------------------
  // Core dispatch — used by both stdio and WebSocket transports
  // ---------------------------------------------------------------------------

  private async dispatch(
    req: Request,
    send: (msg: object) => void,
    abortControllers?: Map<Id, AbortController>,
    /** Session keys granted over this connection — torn down when it closes. */
    ownedSessionKeys?: Set<string>,
  ): Promise<void> {
    const id = req.id ?? null;
    const controllers = abortControllers ?? this.abortControllers;

    const sendResult = (result: unknown) => send({ jsonrpc: '2.0', id, result });
    const sendError = (code: number, message: string) =>
      send({ jsonrpc: '2.0', id, error: { code, message } });
    const sendStream = (event: AgentEvent) =>
      send({ jsonrpc: '2.0', method: '$/stream', params: { requestId: id, event } });

    try {
      const mission = await handleMissionsRpc(this.missions, req.method, req.params);
      if (mission !== null) {
        if ('error' in mission) sendError(mission.error.code, mission.error.message);
        else sendResult(mission.result);
        return;
      }
      switch (req.method) {
        case 'initialize':
          sendResult({
            protocolVersion: '1.0',
            serverName: 'ethos',
            capabilities: { streaming: true },
          });
          break;

        case 'new_session':
          sendResult({
            sessionKey: `acp:${randomUUID()}`,
            personalityId:
              (req.params as { personalityId?: string } | undefined)?.personalityId ?? null,
          });
          break;

        case 'prompt': {
          const p = req.params as PromptParams;
          // A prompt that already answered may still be draining its turn —
          // wait for it rather than refuse (see `sessionTails`).
          const tail = this.sessionTails.get(p.sessionKey);
          if (tail) await tail;
          if (this.busySessions.has(p.sessionKey)) {
            sendError(-32000, `Session ${p.sessionKey} has a prompt in progress`);
            return;
          }
          const ac = new AbortController();
          controllers.set(id, ac);
          this.busySessions.add(p.sessionKey);
          // F07 — the RESULT and the TURN end at different moments. AgentLoop
          // yields `done` BEFORE its turn-end work (`maybeConsolidateAtTurnEnd`
          // in packages/core/src/agent-loop/turn-end.ts: the context engine's
          // `onTurnComplete`, the memory flush, auto-compaction) and `error`
          // before its usage flush and trace close. So the result goes out at
          // the terminal event, the iterator is drained behind it — its events
          // drained, not streamed, since the request is already answered — and
          // the session stays busy (and cancellable) until the drain ends.
          // Pinned by `__tests__/turn-tail.test.ts`.
          let answered = false;
          let releaseTail: () => void = () => {};
          try {
            let fullText = '';
            let turnCount = 0;
            // audience: private-by-design (ACP owner editor client; no audience passed so core uses the session's own — E5)
            for await (const event of this.runner.run(p.text, {
              sessionKey: p.sessionKey,
              personalityId: p.personalityId,
              abortSignal: ac.signal,
              credentialPrompt: true,
              ...(p.untrustedOrigin === true ? { untrustedOrigin: true } : {}),
            })) {
              if (answered) continue;
              const refusal = credentialRefusalText(event);
              if (refusal !== null) fullText = refusal;
              if (event.type === 'done') {
                turnCount = event.turnCount as number;
                // A `returnDirect` tool result arrives only as `done.text`,
                // after any preamble that streamed: the result is the WHOLE
                // reply — streamed text plus `answerSuffix` (@ethosagent/types).
                fullText += answerSuffix(fullText, event.text as string | undefined);
              } else {
                if (event.type === 'text_delta') fullText += event.text as string;
                sendStream(event);
              }
              if (event.type === 'done' || event.type === 'error') {
                answered = true;
                this.lastTurnAt = Date.now();
                sendResult({ text: fullText, turnCount });
                this.sessionTails.set(
                  p.sessionKey,
                  new Promise<void>((resolve) => {
                    releaseTail = resolve;
                  }),
                );
              }
            }
            // An iterator that ends without `done` or `error` (AgentLoop
            // always yields one; a runner need not): answer with what
            // accumulated.
            if (!answered) {
              answered = true;
              this.lastTurnAt = Date.now();
              sendResult({ text: fullText, turnCount });
            }
          } catch (err) {
            // A failure in the tail of an answered turn must not send a second
            // response for the same request id — but it is not silent either.
            if (!answered) throw err;
            this.logger.warn('acp: turn tail failed after the result was sent', {
              sessionKey: p.sessionKey,
              error: err instanceof Error ? err.message : String(err),
            });
          } finally {
            controllers.delete(id);
            this.busySessions.delete(p.sessionKey);
            this.sessionTails.delete(p.sessionKey);
            releaseTail();
          }
          break;
        }

        case 'cancel': {
          const p = req.params as { requestId: Id };
          controllers.get(p.requestId)?.abort();
          sendResult({ ok: true });
          break;
        }

        case 'fork_session':
          await this.handleForkSession(id, req.params as { sessionKey: string }, send);
          break;

        case 'resume_session':
          await this.handleResumeSession(id, req.params as { sessionKey: string }, send);
          break;

        case 'session/registerMcpServers': {
          const p = req.params as {
            servers: McpServerConfig[];
            personalityId?: string;
            sessionKey?: string;
          };
          const result = await this.handleRegisterMcpServers(p, ownedSessionKeys);
          sendResult(result);
          break;
        }

        case 'session/end': {
          const p = req.params as { sessionKey: string };
          await this.handleSessionEnd(p.sessionKey);
          sendResult({ ok: true });
          break;
        }

        case 'mesh.register': {
          const p = req.params as Omit<MeshEntry, 'registeredAt' | 'lastHeartbeatAt'>;
          if (!this.mesh) {
            sendError(-32000, 'Mesh not configured');
            return;
          }
          await this.mesh.register(p);
          sendResult({ ok: true });
          break;
        }

        case 'mesh.status':
          sendResult({ agents: this.mesh ? await this.mesh.list() : [] });
          break;

        case 'notify': {
          const p = req.params as { kind: string; ref?: string; mode?: string };
          if (!p.kind || typeof p.kind !== 'string') {
            sendError(-32602, 'kind is required');
            return;
          }
          if (p.mode === 'notify') {
            await this.deliverPassiveNotify(p.kind, p.ref).catch(() => {});
            sendResult({ ok: true, queued: this.lane.length });
            break;
          }
          const prompt = renderNotifyPrompt(p.kind, p.ref);
          const sessionKey = `notify:${p.kind}:${Date.now()}`;
          void this.lane.enqueue(async (_signal) => {
            await this.runBlocking(prompt, sessionKey).catch(() => {});
          });
          sendResult({ ok: true, queued: this.lane.length });
          break;
        }

        case 'spawn': {
          if (!this.jobStore || !this.backgroundExecutor) {
            sendError(-32000, 'Background jobs are not enabled on this agent');
            return;
          }
          const p = req.params as {
            text: string;
            personalityId?: string;
            label?: string;
            maxCostUsd?: number | null;
            roomAudience?: unknown;
          };
          if (!p.text || typeof p.text !== 'string') {
            sendError(-32602, 'text is required');
            return;
          }
          const rosterError = await this.checkSpawnRoster(p.personalityId);
          if (rosterError) {
            sendError(-32602, rosterError);
            return;
          }
          const sk = `acp:${randomUUID()}`;
          const label = sanitizeJobLabel(p.label);
          const job = await this.jobStore.create({
            owner: this.backgroundExecutor.owner,
            parentSessionKey: sk,
            rootSessionKey: sk,
            childSessionKey: `${sk}:job`,
            depth: 0,
            prompt: p.text,
            ...(p.personalityId ? { personalityId: p.personalityId } : {}),
            ...(label ? { label } : {}),
            ...(typeof p.maxCostUsd === 'number' ? { maxCostUsd: p.maxCostUsd } : {}),
            // An ACP spawn comes from the local owner's editor client, like its
            // `acp:` turns (private by design); stamped so the row never falls to
            // the legacy origin rule (`jobRoomAudience`, extensions/job-runner).
            // A team dispatcher may forward a shared kanban task's stamp (D20);
            // only `'shared'` is honoured — a request can narrow, never widen.
            roomAudience: p.roomAudience === 'shared' ? 'shared' : 'private',
          });
          this.backgroundExecutor.nudge();
          sendResult({ jobId: job.id, status: job.status });
          break;
        }

        case 'job_status': {
          if (!this.jobStore) {
            sendError(-32000, 'Background jobs are not enabled on this agent');
            return;
          }
          const p = req.params as { jobId: string };
          const job = await this.jobStore.get(p.jobId);
          if (!job) {
            sendResult({ found: false });
            return;
          }
          sendResult({
            found: true,
            status: job.status,
            summary: job.summary ?? null,
            error: job.error ?? null,
            spendUsd: job.spendUsd,
          });
          break;
        }

        default:
          sendError(-32601, `Method not found: ${req.method}`);
      }
    } catch (err) {
      sendError(-32000, err instanceof Error ? err.message : String(err));
    }
  }

  // ---------------------------------------------------------------------------
  // Phase 5 — session/registerMcpServers handler
  // ---------------------------------------------------------------------------

  private async handleRegisterMcpServers(
    params: {
      servers: McpServerConfig[];
      personalityId?: string;
      sessionKey?: string;
    },
    ownedSessionKeys?: Set<string>,
  ): Promise<{ registered: string[]; rejected: { name: string; reason: string }[] }> {
    if (!this._createSessionView) {
      return {
        registered: [],
        rejected: params.servers.map((s) => ({
          name: s.name,
          reason: 'MCP session views not configured on this server',
        })),
      };
    }

    const sessionKey = params.sessionKey ?? `acp:ephemeral:${randomUUID()}`;
    const allowlist = this._resolveAllowlist?.(params.personalityId);

    let view = this._sessionViews.get(sessionKey);
    if (!view) {
      if (this._sessionViews.size >= MAX_ACP_SESSIONS) {
        return {
          registered: [],
          rejected: params.servers.map((s) => ({
            name: s.name,
            reason: `Session limit reached (max ${MAX_ACP_SESSIONS})`,
          })),
        };
      }
      view = this._createSessionView();
      this._sessionViews.set(sessionKey, view);
    }
    ownedSessionKeys?.add(sessionKey);

    return view.registerSessionServers(params.servers, allowlist);
  }

  private async handleSessionEnd(sessionKey: string): Promise<void> {
    const view = this._sessionViews.get(sessionKey);
    if (view) {
      await view.teardown();
      this._sessionViews.delete(sessionKey);
    }
  }

  /**
   * Tear down every session view granted over a transport connection that has
   * closed. A client that drops or crashes without sending `session/end` would
   * otherwise leave its granted MCP connections live until process exit, and
   * the orphaned views would keep counting against MAX_ACP_SESSIONS. The
   * connectionless HTTP `/rpc` transport has no such signal — those clients
   * must call `session/end`.
   */
  private async teardownOwnedSessions(sessionKeys: Set<string>): Promise<void> {
    const keys = [...sessionKeys];
    sessionKeys.clear();
    await Promise.allSettled(keys.map((key) => this.handleSessionEnd(key)));
  }

  // ---------------------------------------------------------------------------
  // Session helpers
  // ---------------------------------------------------------------------------

  private async handleForkSession(
    id: Id,
    params: { sessionKey: string },
    send: (msg: object) => void,
  ): Promise<void> {
    const sendResult = (r: unknown) => send({ jsonrpc: '2.0', id, result: r });
    const sendError = (code: number, msg: string) =>
      send({ jsonrpc: '2.0', id, error: { code, message: msg } });

    const source = await this.session.getSessionByKey(params.sessionKey);
    if (!source) {
      sendError(-32000, `Session not found: ${params.sessionKey}`);
      return;
    }

    // The shared fork (packages/core/src/session-fork.ts): full history, every
    // message field, title/metadata, and `parentSessionId` pointing at the source.
    const newKey = `acp:fork:${randomUUID()}`;
    await forkSession(this.session, source.id, { key: newKey });

    sendResult({ sessionKey: newKey });
  }

  private async handleResumeSession(
    id: Id,
    params: { sessionKey: string },
    send: (msg: object) => void,
  ): Promise<void> {
    const sendResult = (r: unknown) => send({ jsonrpc: '2.0', id, result: r });
    const s = await this.session.getSessionByKey(params.sessionKey);
    if (!s) {
      sendResult({ exists: false, messageCount: 0 });
      return;
    }
    // No limit: the count is of the whole session, not its newest 10k rows.
    const messages = await this.session.getMessages(s.id);
    sendResult({ exists: true, messageCount: messages.length });
  }

  // ---------------------------------------------------------------------------
  // Shared helpers
  // ---------------------------------------------------------------------------

  private async runBlocking(
    text: string,
    sessionKey: string,
    personalityId?: string,
    roomAudience?: 'shared',
    untrustedOrigin = false,
  ): Promise<{ text: string; turnCount: number }> {
    let fullText = '';
    let turnCount = 0;
    let failure: string | undefined;
    // audience: session-judged (verification round E5). ACP names `'shared'`
    // only for a `/notify` carrying a shared kanban task's stamp (D20) and
    // otherwise passes none: the session key is CLIENT-supplied, and an
    // explicit `'private'` would run a pre-upgrade group lane key private.
    // With no audience, turn-setup uses the session's own (`isSharedSession`)
    // and — no `judgeAudience` — never records a judged-private stamp.
    for await (const event of this.runner.run(text, {
      sessionKey,
      personalityId,
      credentialPrompt: true,
      ...(roomAudience ? { roomAudience } : {}),
      ...(untrustedOrigin ? { untrustedOrigin: true } : {}),
    })) {
      const refusal = credentialRefusalText(event);
      if (refusal !== null) fullText = refusal;
      if (event.type === 'text_delta') fullText += event.text as string;
      if (event.type === 'done') {
        turnCount = event.turnCount as number;
        // A `returnDirect` tool result arrives only as `done.text`, after any
        // preamble that streamed: the result is the whole reply.
        fullText += answerSuffix(fullText, event.text as string | undefined);
      }
      if (event.type === 'error' && failure === undefined) failure = event.error as string;
    }
    // Thrown only once the iterator is exhausted: AgentLoop yields `error`
    // before its usage flush and trace close, and throwing inside the loop
    // closes the generator and skips them (F07). Pinned by
    // `__tests__/turn-tail.test.ts`.
    if (failure !== undefined) throw new Error(failure);
    return { text: fullText.trim(), turnCount };
  }

  private send(msg: object): void {
    this.output.write(`${JSON.stringify(msg)}\n`);
  }

  // Keep legacy private helpers for stdio compat (still called by start() via dispatch)
  private sendError(id: Id, code: number, message: string): void {
    this.send({ jsonrpc: '2.0', id, error: { code, message } });
  }
}

// ---------------------------------------------------------------------------
// HTTP helpers
// ---------------------------------------------------------------------------

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

/**
 * A `label` supplied by a peer is untrusted. Accept it only when it matches the
 * slug shape jobs use internally; otherwise drop it (the job just has no label).
 */
function sanitizeJobLabel(label: unknown): string | undefined {
  return typeof label === 'string' && /^[a-z0-9-]{1,32}$/.test(label) ? label : undefined;
}
