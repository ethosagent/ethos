import type { AgentEvent, ExecChunk, Logger } from '@ethosagent/types';
import { AcpConnection } from './acp-connection';
import type { AcpGatePolicy, AcpGateRequest } from './acp-gate';
import {
  ACP_METHODS,
  ACP_PROTOCOL_VERSION,
  type AcpInitializeResult,
  type AcpNewSessionResult,
  type AcpPromptResult,
  type AcpRequestPermissionParams,
  type AcpRequestPermissionResult,
  type AcpSessionNotificationParams,
} from './acp-protocol';
import {
  assertRelayDir,
  buildCleanupCommand,
  buildInboxWriteArgv,
  buildInboxWriteStdin,
  buildRelayCommand,
  parseProbeOutput,
  RELAY_PROBE_CMD,
} from './relay';
import { AcpEventTranslator } from './translate';

/**
 * The exec surface the host needs, structurally: wiring adapts `SandboxLifecycleManager.exec`
 * (extensions/execution-sandbox/src/manager.ts) to it, so this package imports no sandbox package
 * and the frozen `SandboxProvider` contract is untouched (D-P2-6).
 */
export interface SandboxExecPort {
  exec(
    key: string,
    cmd: string,
    o: {
      env: Record<string, string>;
      cwd?: string;
      stdin?: string;
      signal?: AbortSignal;
      timeoutMs?: number;
      /**
       * A bounded cleanup that kills the agent: the adapter maps it to
       * `SandboxExecContext.teardown`, so it runs even past the sandbox cost cap. Only
       * `buildCleanupCommand`'s call site sets it.
       */
      teardown?: boolean;
    },
  ): AsyncIterable<ExecChunk>;
  /** Whether the provider accepts `stdin` on exec (`capabilities.stdin`). */
  stdinSupported(key: string): Promise<boolean>;
}

const HANDSHAKE_TIMEOUT_MS = 30_000;
const STDERR_TAIL_CHARS = 2_000;
const DIGEST_MAX_CHARS = 300;
/** Ceiling on the long relay exec; the abort signal normally ends it first. */
const RELAY_EXEC_TIMEOUT_MS = 6 * 60 * 60 * 1000;
const CLEANUP_TIMEOUT_MS = 20_000;
const CANCEL_FLUSH_MS = 2_000;
/** Host-side ceiling on one short write exec (the provider's own timeout is not trusted). */
const WRITE_TIMEOUT_MS = 30_000;

export interface SandboxAcpHostSpec {
  /** The goal's box key (`goal:<goalId>`, D-P2-7). */
  key: string;
  jobId: string;
  prompt: string;
  /** Agent cwd inside the box; also the cwd of the long exec. */
  workspace: string;
  command: string;
  args: readonly string[];
  /** Agent environment, passed on the long exec only (never persisted by the contract). */
  env: Record<string, string>;
  signal: AbortSignal;
  appendLog: (stream: 'stdout' | 'stderr', line: string) => void;
  gate: AcpGatePolicy;
  logger?: Logger;
  /** Relay dir inside the box; default `/tmp/ethos-acp-<jobId prefix>-<random>`. */
  relayDir?: string;
}

export interface SandboxAcpHostDeps {
  handshakeTimeoutMs?: number;
  /** Test seam: force the no-stdin path regardless of the port. */
  forceArgvWrites?: boolean;
  /** Test seam: base64 characters per argv chunk. */
  argvChunkChars?: number;
  /** Host timer per write exec; default 30 s. */
  writeTimeoutMs?: number;
}

function digestOf(rawInput: unknown): string {
  if (rawInput === undefined) return '';
  try {
    const text = JSON.stringify(rawInput);
    return text.length > DIGEST_MAX_CHARS ? `${text.slice(0, DIGEST_MAX_CHARS)}…` : text;
  } catch {
    return String(rawInput);
  }
}

async function drain(it: AsyncIterable<ExecChunk>): Promise<{ stdout: string; code: number }> {
  let stdout = '';
  // No exit chunk means the exec did not finish normally: never read that as success.
  let code = -1;
  for await (const c of it) {
    if (c.stream === 'stdout') stdout += c.data;
    else if (c.stream === 'exit') code = c.code;
  }
  return { stdout, code };
}

/**
 * Probe whether the box can host the relay. Returns the missing binaries (empty = ok). A failed
 * probe exec throws; the caller treats that as "unsupported" (fail closed).
 */
export async function probeAcpRelay(
  port: SandboxExecPort,
  key: string,
  signal?: AbortSignal,
): Promise<string[]> {
  const { stdout, code } = await drain(
    port.exec(key, RELAY_PROBE_CMD, { env: {}, ...(signal ? { signal } : {}), timeoutMs: 30_000 }),
  );
  if (code !== 0) throw new Error(`relay probe exited ${code}`);
  return parseProbeOutput(stdout);
}

/**
 * Runs one ACP agent inside a sandbox box over the in-box relay (relay.ts) and yields the turn's
 * AgentEvents, with the same handshake and permission round trip as `runAcpHost` (host.ts).
 *
 * Failure modes, all surfaced as a final `error` event (never a throw, never a hang):
 *   acp_handshake_failed   initialize/session/new/prompt rejected or timed out
 *   acp_host_died          the long exec ended before the turn settled (stderr tail attached)
 *   acp_relay_write_failed a host->agent write exec failed; the run ends (no retry: at-most-once)
 * Abort: session/cancel is flushed (bounded), the long exec is aborted, and a cleanup exec kills
 * the agent and removes the relay dir. Limitation: the cleanup kills by pid, so grandchildren the
 * agent forked may live until the box is destroyed. Pinned by sandbox-host.test.ts.
 */
export class SandboxAcpHost {
  constructor(
    private readonly port: SandboxExecPort,
    private readonly deps: SandboxAcpHostDeps = {},
  ) {}

  async *run(spec: SandboxAcpHostSpec): AsyncIterable<AgentEvent> {
    const { port } = this;
    const dir =
      spec.relayDir ??
      `/tmp/ethos-acp-${spec.jobId.replace(/[^A-Za-z0-9]/g, '').slice(0, 8)}-${Math.random().toString(36).slice(2, 8)}`;
    const handshakeTimeoutMs = this.deps.handshakeTimeoutMs ?? HANDSHAKE_TIMEOUT_MS;
    const writeTimeoutMs = this.deps.writeTimeoutMs ?? WRITE_TIMEOUT_MS;
    // Never a throw: a bad dir or a failing capability probe is a final error event, and nothing
    // has started in the box yet so there is nothing to clean up. Pinned by sandbox-host.test.ts.
    try {
      assertRelayDir(dir);
    } catch (err) {
      yield {
        type: 'error',
        error: err instanceof Error ? err.message : String(err),
        code: 'acp_relay_dir_invalid',
      };
      return;
    }
    // Aborted before start: start nothing, so nothing can be orphaned (sandbox-host.test.ts).
    if (spec.signal.aborted) return;
    let useStdin: boolean;
    try {
      useStdin = !this.deps.forceArgvWrites && (await port.stdinSupported(spec.key));
    } catch (err) {
      yield {
        type: 'error',
        error: `acp relay capability probe failed: ${err instanceof Error ? err.message : String(err)}`,
        code: 'acp_relay_unsupported',
      };
      return;
    }
    if (spec.signal.aborted) return;

    const translator = new AcpEventTranslator();
    const queue: AgentEvent[] = [];
    let wake: (() => void) | null = null;
    let closed = false;
    let aborted = false;
    let finished = false;
    const failureBox: { current: { code: string; error: Error } | null } = { current: null };
    let stderrTail = '';
    let stderrLineBuffer = '';
    let sessionId: string | undefined;
    const bump = (): void => {
      wake?.();
      wake = null;
    };
    const fail = (code: string, err: unknown): void => {
      if (!failureBox.current) {
        failureBox.current = { code, error: err instanceof Error ? err : new Error(String(err)) };
      }
      bump();
    };

    // Host -> agent: one write exec per message, strictly serialized so seq order is delivery order.
    let seq = 0;
    let writeChain: Promise<void> = Promise.resolve();
    let writesBroken = false;
    const writeAbort = new AbortController();
    // One bounded write exec: raced against a host timer and `writeAbort`, so a provider that
    // never returns (or ignores its signal) cannot wedge the run. Pinned by sandbox-host.test.ts.
    // The SandboxLifecycleManager used to hibernate on budget while the long relay exec held the
    // lane, starving these short execs; that deadlock is fixed in the manager (a cap hit with an
    // exec in flight refuses and hibernates after the lane drains), pinned by
    // extensions/execution-sandbox/src/__tests__/manager-budget-inflight.test.ts.
    const boundedExec = async (cmd: string, stdin?: string): Promise<void> => {
      const ac = new AbortController();
      const onAbort = (): void => ac.abort();
      writeAbort.signal.addEventListener('abort', onAbort, { once: true });
      let timer: ReturnType<typeof setTimeout> | undefined;
      const stop = new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          ac.abort();
          reject(new Error(`inbox write timed out after ${writeTimeoutMs} ms`));
        }, writeTimeoutMs);
        timer.unref?.();
        const rejectAborted = (): void => reject(new Error('inbox write aborted'));
        if (writeAbort.signal.aborted) rejectAborted();
        else writeAbort.signal.addEventListener('abort', rejectAborted, { once: true });
      });
      stop.catch(() => {});
      try {
        const work = drain(
          port.exec(spec.key, cmd, {
            env: {},
            ...(stdin !== undefined ? { stdin } : {}),
            signal: ac.signal,
            timeoutMs: writeTimeoutMs,
          }),
        );
        work.catch(() => {});
        const r = await Promise.race([work, stop]);
        if (r.code !== 0) throw new Error(`inbox write exited ${r.code}`);
      } finally {
        clearTimeout(timer);
        writeAbort.signal.removeEventListener('abort', onAbort);
      }
    };
    const enqueueWrite = (line: string): void => {
      if (closed) return;
      const n = ++seq;
      writeChain = writeChain.then(async () => {
        if (writesBroken) return;
        try {
          if (useStdin) {
            await boundedExec(buildInboxWriteStdin(dir, n), line);
          } else {
            for (const cmd of buildInboxWriteArgv(dir, n, line, this.deps.argvChunkChars)) {
              await boundedExec(cmd);
            }
          }
        } catch (err) {
          writesBroken = true;
          fail('acp_relay_write_failed', err);
        }
      });
    };

    const conn = new AcpConnection(
      enqueueWrite,
      async (method, params) => {
        if (method !== ACP_METHODS.requestPermission) {
          throw new Error(`unsupported client method: ${method}`);
        }
        const p = params as AcpRequestPermissionParams;
        const label = p.toolCall.name ?? p.toolCall.title ?? undefined;
        const gateReq: AcpGateRequest = {
          requestId: p.toolCall.toolCallId,
          jobId: spec.jobId,
          sessionId: p.sessionId,
          toolCallId: p.toolCall.toolCallId,
          ...(label ? { toolName: label } : {}),
          ...(p.toolCall.kind ? { kind: p.toolCall.kind } : {}),
          digest: digestOf(p.toolCall.rawInput),
          ...(p.toolCall.rawInput !== undefined ? { rawInput: p.toolCall.rawInput } : {}),
          options: p.options,
        };
        try {
          const outcome = await spec.gate(gateReq);
          return { outcome } satisfies AcpRequestPermissionResult;
        } catch (err) {
          spec.logger?.warn('sandbox acp host: gate policy failed; cancelling the request', {
            jobId: spec.jobId,
            error: err instanceof Error ? err.message : String(err),
          });
          return { outcome: { outcome: 'cancelled' } } satisfies AcpRequestPermissionResult;
        }
      },
      (method, params) => {
        if (method !== ACP_METHODS.sessionUpdate) return;
        queue.push(...translator.translate((params as AcpSessionNotificationParams).update));
        bump();
      },
      spec.logger,
    );

    // Agent -> host: the long exec's stdout.
    const longAbort = new AbortController();
    const onSpecAbort = (): void => {
      aborted = true;
      if (sessionId) conn.notify(ACP_METHODS.sessionCancel, { sessionId });
      bump();
    };
    if (spec.signal.aborted) aborted = true;
    else spec.signal.addEventListener('abort', onSpecAbort, { once: true });

    const pump = (async () => {
      try {
        for await (const c of port.exec(spec.key, buildRelayCommand(dir, spec.command, spec.args), {
          env: spec.env,
          cwd: spec.workspace,
          signal: longAbort.signal,
          timeoutMs: RELAY_EXEC_TIMEOUT_MS,
        })) {
          if (c.stream === 'stdout') conn.push(c.data);
          else if (c.stream === 'stderr') {
            stderrTail = (stderrTail + c.data).slice(-STDERR_TAIL_CHARS);
            stderrLineBuffer += c.data;
            const lines = stderrLineBuffer.split('\n');
            stderrLineBuffer = lines.pop() ?? '';
            for (const line of lines) spec.appendLog('stderr', line);
          } else if (c.stream === 'exit') {
            stderrTail = `${stderrTail}\n[relay exited ${c.code}]`.slice(-STDERR_TAIL_CHARS);
          }
        }
      } catch (err) {
        if (!longAbort.signal.aborted) {
          stderrTail = `${stderrTail}\n${err instanceof Error ? err.message : String(err)}`.slice(
            -STDERR_TAIL_CHARS,
          );
        }
      } finally {
        if (stderrLineBuffer) spec.appendLog('stderr', stderrLineBuffer);
        stderrLineBuffer = '';
        closed = true;
        conn.rejectAllPending(new Error('acp relay exec ended'));
        bump();
      }
    })();

    void (async () => {
      try {
        await conn.request<AcpInitializeResult>(
          ACP_METHODS.initialize,
          {
            protocolVersion: ACP_PROTOCOL_VERSION,
            clientCapabilities: {
              fs: { readTextFile: false, writeTextFile: false },
              terminal: false,
            },
            clientInfo: { name: 'ethos' },
          },
          handshakeTimeoutMs,
        );
        const session = await conn.request<AcpNewSessionResult>(
          ACP_METHODS.sessionNew,
          { cwd: spec.workspace, mcpServers: [] },
          handshakeTimeoutMs,
        );
        sessionId = session.sessionId;
        if (aborted) return;
        const result = await conn.request<AcpPromptResult>(ACP_METHODS.sessionPrompt, {
          sessionId: session.sessionId,
          prompt: [{ type: 'text', text: spec.prompt }],
        });
        queue.push(...translator.finish(result));
        finished = true;
      } catch (err) {
        // A relay that ended rejects every pending request; that is a dead host, not a bad handshake.
        if (!closed) fail('acp_handshake_failed', err);
      } finally {
        bump();
      }
    })();

    try {
      for (;;) {
        while (queue.length > 0) {
          const ev = queue.shift();
          if (ev) yield ev;
        }
        if (aborted || finished) return;
        const failure = failureBox.current as { code: string; error: Error } | null;
        if (failure) {
          const tail = stderrTail.trim();
          yield {
            type: 'error',
            error:
              failure.code === 'acp_relay_write_failed'
                ? `acp relay write failed: ${failure.error.message}`
                : `acp agent handshake failed: ${failure.error.message}${tail ? ` (${tail})` : ''}`,
            code: failure.code,
          };
          return;
        }
        if (closed) {
          const tail = stderrTail.trim();
          yield {
            type: 'error',
            error: `acp agent process exited before the run settled${tail ? `: ${tail}` : ''}`,
            code: 'acp_host_died',
          };
          return;
        }
        await new Promise<void>((resolve) => {
          wake = resolve;
        });
      }
    } finally {
      spec.signal.removeEventListener('abort', onSpecAbort);
      // Give a queued session/cancel a bounded chance to land before the relay is killed.
      await Promise.race([
        writeChain,
        new Promise<void>((r) => setTimeout(r, CANCEL_FLUSH_MS).unref?.()),
      ]);
      writesBroken = true;
      writeAbort.abort();
      longAbort.abort();
      // Writes are now aborted host-side; settle them before cleanup so a late write does not
      // recreate the dir after it is removed (a write still running in the box can; see relay.ts).
      await writeChain;
      try {
        await drain(
          port.exec(spec.key, buildCleanupCommand(dir), {
            env: {},
            signal: AbortSignal.timeout(CLEANUP_TIMEOUT_MS),
            timeoutMs: CLEANUP_TIMEOUT_MS,
            teardown: true,
          }),
        );
      } catch (err) {
        spec.logger?.warn('sandbox acp host: relay cleanup failed', {
          jobId: spec.jobId,
          error: err instanceof Error ? err.message : String(err),
        });
      }
      await Promise.race([
        pump,
        new Promise<void>((r) => setTimeout(r, CANCEL_FLUSH_MS).unref?.()),
      ]);
    }
  }
}
