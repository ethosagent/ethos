// @ethosagent/execution-agentcore: the AWS Bedrock AgentCore Code Interpreter sandbox provider
// (plan 08 Task 2.4).
//
// A thin `SandboxProvider` over `@aws-sdk/client-bedrock-agentcore` (+ `-control`) 3.1169.0.
// It only starts, runs in, stops and lists sessions; lifecycle policy, the ledger, reapers,
// per-exec secrets and their scrub stay in `@ethosagent/execution-sandbox`, whose
// `SandboxLifecycleManager` is the only caller of these methods
// (extensions/execution-sandbox/src/__tests__/single-owner.test.ts). Every SDK name was verified
// against the pinned .d.ts; see the research notes in the PR and the comments in ./map.ts.
//
// Credentials: `execution/agentcore/access_key_id`, `secret_access_key` and the optional
// `session_token` are read from the vault through `ctx.secrets` and handed to the SDK as an
// explicit `credentials` object, so the AWS default chain never applies (./client.ts says how,
// `__tests__/client.test.ts` pins it). `isAvailable()` is that vault presence check plus a region,
// and never dials AWS. This package reads no host env (`__tests__/no-process-env.test.ts`).
//
// Honest limits (all in the capability flags or the errors, none silent):
//  - No pause or snapshot: `hibernate: 'none'`, unless `workspaceMount` names an EFS or S3 Files
//    access point, in which case files live on the mount (plan 08 C9).
//  - The network mode belongs to the interpreter, not the session: only a SANDBOX interpreter's
//    egress is enforced; PUBLIC and VPC run nothing unless `acceptUnfilteredEgress` is true
//    (`checkEgress`, ./map.ts); the configured `networkMode` is checked against the real
//    interpreter (control plane `GetCodeInterpreter`) before every first create.
//  - The session TTL is absolute (`sessionTimeoutSeconds`): there is no `touch`.
//  - With a mount every workspace shares ONE file tree (the access point is a single directory and
//    the seed clones to a fixed path), so the mount suits a single-tenant deployment.
//  - A command that times out or is aborted keeps running inside the session (no kill call is
//    used); the session's TTL or `destroy` ends it.

import {
  acceptsUnfilteredEgress,
  callbackStreamToChunks,
  callWith,
  cappedSink,
  createdAtOrNow,
  ensureWorkspaceRoot,
  matchesTags,
  memoizeUntilReject,
  SANDBOX_WORKSPACE_ROOT,
  shellQuote,
  UNFILTERED_EGRESS_WARNING,
} from '@ethosagent/execution-sandbox';
import type { SandboxProvider, SandboxProviderFactory, SandboxSpec } from '@ethosagent/types';
import { SandboxProviderError } from '@ethosagent/types';
import { createAgentCoreClient } from './client';
import type { AgentCoreClientFactory, AgentCoreClientLike } from './client-like';
import {
  agentcoreCapabilities,
  checkEgress,
  decodeSessionName,
  encodeSessionName,
  isGone,
  type NetworkMode,
  parseNetworkMode,
  parseWorkspaceMount,
  sessionTimeoutSeconds,
  toProviderError,
} from './map';
import {
  InterpreterSchema,
  narrow,
  SessionInfoSchema,
  StartedSessionSchema,
  ToolResultSchema,
} from './schemas';

export { createAgentCoreClient } from './client';
export type {
  AgentCoreClientFactory,
  AgentCoreClientLike,
  AgentCoreConnection,
  AgentCoreCredentials,
} from './client-like';
export { AGENTCORE_DEFAULT_NETWORK_MODE, agentcoreCapabilities } from './map';

export const PROVIDER_NAME = 'agentcore';
/** Vault refs (`execution/<provider>/<snake_field>`, plan 08 O5). */
export const AGENTCORE_ACCESS_KEY_ID_REF = 'execution/agentcore/access_key_id';
export const AGENTCORE_SECRET_ACCESS_KEY_REF = 'execution/agentcore/secret_access_key';
export const AGENTCORE_SESSION_TOKEN_REF = 'execution/agentcore/session_token';
/** The AWS-managed interpreter (plan 08 Task 2.4; the id is from the AWS docs, not the d.ts). */
export const AGENTCORE_DEFAULT_INTERPRETER = 'aws.codeinterpreter.v1';
/** Never run against a real AgentCore account (no `test:live` run recorded): Settings shows a badge. */
export const AGENTCORE_LIVE_VERIFIED = false;

type FactoryCtx = Parameters<SandboxProviderFactory>[0];

const NOOP_SINK = { onStdout: () => undefined, onStderr: () => undefined };

/**
 * Build the provider from `execution.sandbox.providers.agentcore.*` (minus the credentials) and
 * the vault. `deps.client` replaces the SDK facade; tests inject a recorder so `pnpm test` stays
 * offline. Invalid `networkMode` or `workspaceMount` values throw a `SandboxProviderError`
 * ('unsupported') here, before any call.
 */
export function createAgentCoreSandboxProvider(
  ctx: FactoryCtx,
  deps: { client?: AgentCoreClientFactory } = {},
): SandboxProvider {
  const region = ctx.config.region || undefined;
  const codeInterpreterId = ctx.config.codeInterpreterId || AGENTCORE_DEFAULT_INTERPRETER;
  const configuredMode = parseNetworkMode(ctx.config.networkMode);
  const mount = parseWorkspaceMount(ctx.config.workspaceMount);
  const acceptUnfilteredEgress = acceptsUnfilteredEgress(ctx.config);
  const makeClient = deps.client ?? createAgentCoreClient;
  const capabilities = agentcoreCapabilities({
    region,
    mount: mount !== undefined,
    networkMode: configuredMode,
  });

  const credentials = async () => {
    const [accessKeyId, secretAccessKey, sessionToken] = await Promise.all([
      ctx.secrets.get(AGENTCORE_ACCESS_KEY_ID_REF),
      ctx.secrets.get(AGENTCORE_SECRET_ACCESS_KEY_REF),
      ctx.secrets.get(AGENTCORE_SESSION_TOKEN_REF),
    ]);
    if (!accessKeyId || !secretAccessKey) return null;
    return { accessKeyId, secretAccessKey, ...(sessionToken ? { sessionToken } : {}) };
  };
  // Built on first use; missing credentials are not kept, so a key set later is picked up.
  const clientNow = memoizeUntilReject(async (): Promise<AgentCoreClientLike> => {
    const creds = await credentials();
    if (!creds) {
      throw new SandboxProviderError(
        'auth',
        false,
        'no AWS credentials: set execution.sandbox.providers.agentcore.accessKeyId and secretAccessKey (stored at execution/agentcore/access_key_id and secret_access_key)',
      );
    }
    if (!region) {
      throw new SandboxProviderError(
        'unavailable',
        false,
        'no AWS region: set execution.sandbox.providers.agentcore.region (the host AWS_REGION is deliberately not read)',
      );
    }
    return makeClient({ region, credentials: creds, codeInterpreterId });
  });
  /** One SDK call, its failure mapped to the port's typed error. */
  const call = callWith(clientNow, toProviderError);

  // The interpreter's real network mode must equal the configured one (egress is decided by the
  // interpreter, not the session). The AWS-managed `aws.*` interpreters may not be readable on the
  // control plane (U in the d.ts), so for those a failed lookup trusts the configured mode.
  const verifiedMode = memoizeUntilReject(async (): Promise<NetworkMode> => {
    let actual: NetworkMode;
    try {
      const raw = await call((c) => c.getInterpreter());
      actual = narrow(InterpreterSchema, raw, 'code interpreter').networkConfiguration.networkMode;
    } catch (err) {
      if (!codeInterpreterId.startsWith('aws.')) throw err;
      ctx.logger.warn('agentcore: could not read the managed interpreter; trusting networkMode', {
        codeInterpreterId,
        networkMode: configuredMode,
        error: String(err),
      });
      return configuredMode;
    }
    if (actual !== configuredMode) {
      throw new SandboxProviderError(
        'unsupported',
        false,
        `code interpreter ${codeInterpreterId} has network mode ${actual} but execution.sandbox.providers.agentcore.networkMode is ${configuredMode}; fix the setting so the egress policy is what you think it is`,
      );
    }
    return actual;
  });

  /** Checks shared by create and restore: region pin, egress vs network mode. */
  const admit = async (spec: SandboxSpec): Promise<void> => {
    if (spec.region !== undefined && spec.region !== region) {
      throw new SandboxProviderError(
        'region',
        false,
        `AgentCore is configured for region '${region ?? 'none'}', not '${spec.region}'; set execution.sandbox.providers.agentcore.region or clear execution.sandbox.region`,
      );
    }
    const mode = await verifiedMode();
    const { narrower, unfiltered } = checkEgress(spec.egress, mode, acceptUnfilteredEgress);
    if (narrower) {
      ctx.logger.warn(
        'agentcore: open egress requested on a SANDBOX interpreter; running narrower',
        {
          codeInterpreterId,
        },
      );
    }
    if (unfiltered) {
      ctx.logger.warn(`agentcore: ${UNFILTERED_EGRESS_WARNING}`, {
        codeInterpreterId,
        networkMode: mode,
        requested: spec.egress.mode,
      });
    }
  };

  const startSession = async (spec: SandboxSpec): Promise<string> => {
    const raw = await call((c) =>
      c.startSession({
        name: encodeSessionName(spec.tags),
        sessionTimeoutSeconds: sessionTimeoutSeconds(spec.backstopIdleMs),
        clientToken: crypto.randomUUID(),
        ...(mount ? { mount } : {}),
      }),
    );
    const { sessionId } = narrow(StartedSessionSchema, raw, 'started session');
    // A fresh session may lack the workspace root; one that cannot get it is stopped.
    await ensureWorkspaceRoot({
      run: (cmd) => call((c) => c.run(sessionId, cmd, { env: {}, cwd: '/', ...NOOP_SINK })),
      cleanup: () => call((c) => c.stopSession(sessionId)),
      logger: ctx.logger,
      cleanupLabel: 'agentcore: stop',
      ids: { sessionId },
      toError: toProviderError,
    });
    return sessionId;
  };

  const handleFor = (sessionId: string, spec: SandboxSpec) => ({
    providerId: sessionId,
    ...(spec.region !== undefined ? { region: spec.region } : {}),
  });

  /** Sessions this process destroyed: an ended session on a mount is `hibernated` otherwise. */
  const destroyed = new Set<string>();
  /**
   * Directories `writeFile` already made in each live session, so a write into a known directory
   * skips the mkdir round trip. Dropped when the session ends (hibernate, destroy).
   */
  const madeDirs = new Map<string, Set<string>>();

  const stop = async (sessionId: string): Promise<void> => {
    try {
      await call((c) => c.stopSession(sessionId));
    } catch (err) {
      if (!isGone(err)) throw err;
    }
  };

  return {
    capabilities,

    async isAvailable() {
      return region !== undefined && (await credentials()) !== null;
    },

    async create(spec) {
      await admit(spec);
      return handleFor(await startSession(spec), spec);
    },

    exec(h, cmd, o) {
      if (o.stdin !== undefined) {
        throw new SandboxProviderError('unsupported', false, 'AgentCore has no stdin');
      }
      return callbackStreamToChunks(async (full) => {
        // A result event carries a command's whole output: keep at most `EXEC_OUTPUT_CAP`.
        const sink = cappedSink(full);
        const c = await clientNow();
        const signals = [
          ...(o.signal ? [o.signal] : []),
          ...(o.timeoutMs !== undefined ? [AbortSignal.timeout(o.timeoutMs)] : []),
        ];
        const signal = signals.length > 0 ? AbortSignal.any(signals) : undefined;
        return c.run(h.providerId, cmd, {
          env: { ...o.env },
          // No cwd given: the workspace root, where the seed clones and `sandbox_inspect` reads.
          cwd: o.cwd ?? SANDBOX_WORKSPACE_ROOT,
          ...(signal ? { signal } : {}),
          onStdout: (data) => sink.stdout(data),
          onStderr: (data) => sink.stderr(data),
        });
      }, toProviderError);
    },

    async hibernate(h) {
      if (!mount) {
        throw new SandboxProviderError(
          'unsupported',
          false,
          'AgentCore has no pause or snapshot; set execution.sandbox.providers.agentcore.workspaceMount for filesystem hibernation',
        );
      }
      // The files stay on the mount; a stop that finds the session already ended is a success.
      madeDirs.delete(h.providerId);
      await stop(h.providerId);
      return { handle: { ...h }, performed: 'filesystem' as const };
    },

    async restore(h, spec) {
      if (!mount) {
        throw new SandboxProviderError(
          'unsupported',
          false,
          'AgentCore cannot restore without a workspaceMount',
        );
      }
      // Already running (a restore retried after the manager lost the answer): keep it.
      const live = await call((c) => c.getSession(h.providerId)).then(
        (raw) => narrow(SessionInfoSchema, raw, 'session').status === 'READY',
        (err: unknown) => {
          if (isGone(err)) return false;
          throw err;
        },
      );
      if (live) return { handle: { ...h }, processesPreserved: true };
      await admit(spec);
      return { handle: handleFor(await startSession(spec), spec), processesPreserved: false };
    },

    async destroy(h) {
      // The mount, if any, is not emptied: it is one tree shared by every workspace (README
      // limits), so deleting under it could delete another workspace's files.
      madeDirs.delete(h.providerId);
      await stop(h.providerId);
      destroyed.add(h.providerId);
    },

    async status(h) {
      let raw: unknown;
      try {
        raw = await call((c) => c.getSession(h.providerId));
      } catch (err) {
        if (isGone(err)) return 'gone';
        throw err;
      }
      const s = narrow(SessionInfoSchema, raw, 'session');
      if (s.status === 'READY') return 'running';
      // An ended session keeps its files only on a mount. A session this process destroyed is
      // gone; one destroyed by another process reads as hibernated (the API cannot tell them apart).
      return mount && !destroyed.has(h.providerId) ? 'hibernated' : 'gone';
    },

    async list(tags) {
      const raw = await call((c) => c.listSessions('READY'));
      return raw.flatMap((r) => {
        const s = narrow(SessionInfoSchema, r, 'session list entry');
        const have = decodeSessionName(s.name);
        // Sessions this adapter did not name, and boxes of another deployment, are never listed:
        // the orphan reaper destroys what this returns.
        if (!have || !matchesTags(have, tags)) return [];
        return [
          {
            handle: { providerId: s.sessionId },
            tags: { ...have },
            state: 'running' as const,
            createdAt: createdAtOrNow(s.createdAt.getTime(), Date.now()),
          },
        ];
      });
    },

    async readFile(h, path) {
      const raw = await call((c) => c.readFile(h.providerId, path));
      const r = narrow(ToolResultSchema, raw, 'readFiles result');
      if (r.isError) {
        const text = r.content.map((b) => b.text ?? '').join(' ');
        throw new SandboxProviderError(
          /no such file|not found|does not exist/i.test(text) ? 'not_found' : 'unknown',
          false,
          `AgentCore readFiles failed: ${text || 'no detail'}`,
        );
      }
      for (const b of r.content) {
        if (b.resource?.blob) return b.resource.blob;
        if (b.resource?.text !== undefined) return new TextEncoder().encode(b.resource.text);
        if (b.data) return b.data;
        if (b.text !== undefined) return new TextEncoder().encode(b.text);
      }
      throw new SandboxProviderError(
        'unknown',
        false,
        `AgentCore readFiles returned no content for ${path}`,
      );
    },

    async writeFile(h, path, data) {
      const dir = path.includes('/') ? path.slice(0, path.lastIndexOf('/')) || '/' : '.';
      const made = madeDirs.get(h.providerId) ?? new Set<string>();
      madeDirs.set(h.providerId, made);
      const mkdir = async () => {
        const mk = await call((c) =>
          c.run(h.providerId, `mkdir -p ${shellQuote(dir)}`, {
            env: {},
            cwd: SANDBOX_WORKSPACE_ROOT,
            ...NOOP_SINK,
          }),
        );
        if (mk.exitCode !== 0) {
          throw new SandboxProviderError('unknown', false, `AgentCore: cannot create ${dir}`);
        }
        made.add(dir);
      };
      const write = async () =>
        narrow(
          ToolResultSchema,
          await call((c) => c.writeFile(h.providerId, path, data)),
          'writeFiles result',
        );
      const cached = made.has(dir);
      if (!cached) await mkdir();
      let r = await write();
      // A directory made earlier may have been removed by a command since: make it again, once.
      if (r.isError && cached) {
        made.delete(dir);
        await mkdir();
        r = await write();
      }
      if (r.isError) {
        throw new SandboxProviderError(
          'unknown',
          false,
          `AgentCore writeFiles failed: ${r.content.map((b) => b.text ?? '').join(' ') || 'no detail'}`,
        );
      }
    },
  };
}
