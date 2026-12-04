// Pure mappings between the provider port and the AgentCore Code Interpreter SDKs (plan 08
// Task 2.4). Every SDK name used here is verified in the research file; see the README-style
// notes in index.ts. Nothing here touches the SDK, the network or the host env.

import {
  isGone as isGoneWith,
  type MappedError,
  providerErrorMapper,
  SANDBOX_WORKSPACE_ROOT,
  shellQuote,
} from '@ethosagent/execution-sandbox';
import { type EgressPlan, type SandboxCapabilities, SandboxProviderError } from '@ethosagent/types';
import { ErrorShapeSchema, TagsSchema } from './schemas';

export type NetworkMode = 'SANDBOX' | 'PUBLIC' | 'VPC';
/** `providers.agentcore.networkMode` when unset: the one mode whose egress is enforced. */
export const AGENTCORE_DEFAULT_NETWORK_MODE: NetworkMode = 'SANDBOX';

/** `StartCodeInterpreterSession.sessionTimeoutSeconds`: max 28 800 s, advised min 60 s. */
export const MAX_SESSION_SECONDS = 28_800;
export const MIN_SESSION_SECONDS = 60;
export const MAX_SESSION_MS = MAX_SESSION_SECONDS * 1000;

/** A mounted EFS or S3 Files access point (`ToolsFileSystemConfiguration`). */
export interface AgentCoreMount {
  kind: 'efs' | 's3files';
  fileSystemArn: string;
  accessPointArn: string;
  mountPath: string;
}

/**
 * What AgentCore and this adapter can do. No pause or snapshot exists, so a box's files survive
 * only on a mounted file system (plan 08 C9): with a mount, a stopped session's files stay and a
 * new session on the same mount restores them under a new session id. The network mode belongs
 * to the interpreter, not the session (`networkMode`, control plane), so `egress` follows it: a
 * SANDBOX interpreter can block (`onoff`), while PUBLIC and VPC interpreters let Ethos enforce
 * nothing, not even the cloud metadata deny floor (`none`, so `egressPlan` reports every plan
 * `honoured: false`). `idleBackstop` is a fixed TTL from create (`sessionTimeoutSeconds`:
 * "regardless of ongoing activity"), so there is no `touch`. No stdin, ports, fork or GPU exist in
 * the Invoke tool list.
 */
export function agentcoreCapabilities(opts: {
  region: string | undefined;
  mount: boolean;
  networkMode?: NetworkMode;
}): SandboxCapabilities {
  return {
    provider: 'agentcore',
    hibernate: opts.mount ? 'filesystem' : 'none',
    resumeIdentity: opts.mount ? 'new' : 'same',
    snapshotTtlMs: null,
    snapshot: false,
    egress: (opts.networkMode ?? AGENTCORE_DEFAULT_NETWORK_MODE) === 'SANDBOX' ? 'onoff' : 'none',
    egressDeny: 'none',
    egressLive: false,
    stdin: false,
    ports: 'none',
    fork: false,
    gpu: false,
    regions: opts.region ? [opts.region] : 'unpinnable',
    selfHosted: false,
    maxSessionMs: MAX_SESSION_MS,
    idleBackstop: 'terminate',
    credentialProxy: false,
  };
}

export function parseNetworkMode(raw: string | undefined): NetworkMode {
  const v = (raw ?? '').trim().toUpperCase();
  if (v === '') return AGENTCORE_DEFAULT_NETWORK_MODE;
  if (v === 'SANDBOX' || v === 'PUBLIC' || v === 'VPC') return v;
  throw new SandboxProviderError(
    'unsupported',
    false,
    `execution.sandbox.providers.agentcore.networkMode must be SANDBOX, PUBLIC or VPC, got '${raw}'`,
  );
}

/**
 * `workspaceMount` = `<efs|s3files>|<fileSystemArn>|<accessPointArn>|<mountPath>`. The mount path
 * must be the workspace root: the seed clones into `/workspace/repo` and `sandbox_inspect` reads
 * only `/workspace`, so a mount elsewhere would not hold the files that hibernate claims to keep.
 */
export function parseWorkspaceMount(raw: string | undefined): AgentCoreMount | undefined {
  if (raw === undefined || raw.trim() === '') return undefined;
  const bad = (why: string): never => {
    throw new SandboxProviderError(
      'unsupported',
      false,
      `execution.sandbox.providers.agentcore.workspaceMount: ${why} (expected 'efs|<fileSystemArn>|<accessPointArn>|${SANDBOX_WORKSPACE_ROOT}')`,
    );
  };
  const [kind, fileSystemArn, accessPointArn, mountPath, ...extra] = raw.trim().split('|');
  if (extra.length > 0 || mountPath === undefined) return bad('wrong number of fields');
  if (kind !== 'efs' && kind !== 's3files') return bad(`unknown kind '${kind}'`);
  if (!fileSystemArn?.startsWith('arn:') || !accessPointArn?.startsWith('arn:')) {
    return bad('both ARNs must start with arn:');
  }
  if (mountPath !== SANDBOX_WORKSPACE_ROOT) {
    return bad(`mount path must be ${SANDBOX_WORKSPACE_ROOT}`);
  }
  return { kind, fileSystemArn, accessPointArn, mountPath };
}

/**
 * The egress plan against the interpreter's network mode (plan 08 Wave 2, fail-closed egress).
 * SANDBOX is the only mode this adapter can enforce: a `block` plan runs there, and an `open`
 * plan runs there narrower than asked (no network), which is the fail-safe direction. PUBLIC is
 * open to the internet and VPC egress is the operator's security groups, which the adapter
 * cannot read: there NO plan is enforced, not even the cloud metadata deny floor, so every plan
 * is refused unless the operator opted in with
 * `execution.sandbox.providers.agentcore.acceptUnfilteredEgress: true`; then it runs and the
 * caller logs that it is unfiltered (`egressPlan` already reports `honoured: false`, because
 * `agentcoreCapabilities` declares `egress: 'none'` for those modes). A host/CIDR allowlist
 * cannot arrive on SANDBOX (`egressPlan` maps it to block + `honoured: false` for `onoff`) and is
 * refused if it does. Pinned by `__tests__/map.test.ts` and `__tests__/egress-matrix.test.ts`.
 */
export function checkEgress(
  plan: EgressPlan,
  mode: NetworkMode,
  acceptUnfilteredEgress = false,
): { narrower: boolean; unfiltered: boolean } {
  if (mode !== 'SANDBOX') {
    if (!acceptUnfilteredEgress) {
      throw new SandboxProviderError(
        'unsupported',
        false,
        `the code interpreter's network mode is ${mode}, where Ethos enforces no egress policy and not the cloud metadata deny floor; use a SANDBOX interpreter (execution.sandbox.providers.agentcore.codeInterpreterId and networkMode), or opt in with execution.sandbox.providers.agentcore.acceptUnfilteredEgress: true`,
      );
    }
    return { narrower: false, unfiltered: true };
  }
  if (plan.mode === 'allowHosts' || plan.mode === 'allowCidrs') {
    throw new SandboxProviderError(
      'unsupported',
      false,
      'AgentCore cannot allow a host or CIDR list; only the interpreter network mode (SANDBOX, PUBLIC, VPC) is controllable',
    );
  }
  return { narrower: plan.mode === 'open', unfiltered: false };
}

/** `sessionTimeoutSeconds` = min(maxSession, backstop), within the API's 60..28 800 s. */
export function sessionTimeoutSeconds(backstopIdleMs: number): number {
  const ms = Math.min(MAX_SESSION_MS, Math.max(0, backstopIdleMs));
  return Math.min(MAX_SESSION_SECONDS, Math.max(MIN_SESSION_SECONDS, Math.ceil(ms / 1000)));
}

// The session `name` is the only free-form field a session has (no tags), so the tags `list`
// must find a box by ride in it: `ethos_` + the sorted tags as JSON, base64url, with `-` and `_`
// escaped so the whole name is `[A-Za-z0-9_]`. Charset and length limits of `name` are not in the
// d.ts (research file, "No tags on a session").
const NAME_PREFIX = 'ethos_';

export function encodeSessionName(tags: Record<string, string>): string {
  const sorted = Object.fromEntries(Object.entries(tags).sort(([a], [b]) => a.localeCompare(b)));
  const b64 = Buffer.from(JSON.stringify(sorted), 'utf-8').toString('base64url');
  return NAME_PREFIX + b64.replace(/_/g, '_1').replace(/-/g, '_0');
}

/** The tags in a session name, or `null` for a name this adapter did not write. */
export function decodeSessionName(name: string | undefined): Record<string, string> | null {
  if (!name?.startsWith(NAME_PREFIX)) return null;
  try {
    const b64 = name
      .slice(NAME_PREFIX.length)
      .replace(/_([01])/g, (_m, d: string) => (d === '0' ? '-' : '_'));
    const parsed = TagsSchema.safeParse(
      JSON.parse(Buffer.from(b64, 'base64url').toString('utf-8')),
    );
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

/**
 * `executeCommand` takes only `command` (no env, cwd, stdin or timeout argument), so one call's
 * env and cwd ride in the command line: `bash -c '<exports>; cd <cwd>; <cmd>'`, every value
 * single-quoted. The env is local to that shell, so nothing persists into the next call (kit case
 * `exec-env-is-per-call`). Limitation: the values travel in the command text.
 */
export function shellCommand(cmd: string, env: Record<string, string>, cwd: string): string {
  const lines: string[] = [];
  for (const [k, v] of Object.entries(env)) {
    if (!ENV_NAME.test(k)) {
      throw new SandboxProviderError('unsupported', false, `invalid environment variable name`);
    }
    if (v.includes('\0')) {
      throw new SandboxProviderError('unsupported', false, `environment variable ${k} has a NUL`);
    }
    lines.push(`export ${k}=${shellQuote(v)}`);
  }
  lines.push(`cd ${shellQuote(cwd)} || exit 1`, cmd);
  return `bash -c ${shellQuote(lines.join('\n'))}`;
}

/** What one `executeCommand` result event carries, as port output (see `AgentCoreClientLike.run`). */
export interface ResultOutput {
  stdout?: string;
  stderr?: string;
  exitCode?: number;
}

interface ResultLike {
  content?: ReadonlyArray<{ type?: string | undefined; text?: string | undefined }> | undefined;
  structuredContent?:
    | {
        stdout?: string | undefined;
        stderr?: string | undefined;
        exitCode?: number | undefined;
      }
    | undefined;
  isError?: boolean | undefined;
}

/**
 * One `CodeInterpreterResult` as stdout, stderr and an exit code. The structured fields win
 * (`structuredContent.stdout/stderr/exitCode`); the text blocks are used only when there are
 * none, so the same output is never emitted twice. An `isError` result without an exit code is
 * exit 1 with its text as stderr.
 */
export function outputOfResult(r: ResultLike): ResultOutput {
  const sc = r.structuredContent;
  if (sc && (sc.stdout !== undefined || sc.stderr !== undefined || sc.exitCode !== undefined)) {
    return {
      ...(sc.stdout ? { stdout: sc.stdout } : {}),
      ...(sc.stderr ? { stderr: sc.stderr } : {}),
      ...(sc.exitCode !== undefined ? { exitCode: sc.exitCode } : r.isError ? { exitCode: 1 } : {}),
    };
  }
  const text = (r.content ?? [])
    .filter((b) => b.type === 'text' && b.text)
    .map((b) => b.text)
    .join('');
  return {
    ...(text ? (r.isError ? { stderr: text } : { stdout: text }) : {}),
    ...(r.isError ? { exitCode: 1 } : {}),
  };
}

const BY_NAME: Record<string, MappedError> = {
  AccessDeniedException: ['auth', false],
  UnauthorizedException: ['auth', false],
  UnrecognizedClientException: ['auth', false],
  InvalidClientTokenId: ['auth', false],
  ExpiredTokenException: ['auth', false],
  InvalidSignatureException: ['auth', false],
  SignatureDoesNotMatch: ['auth', false],
  CredentialsProviderError: ['auth', false],
  ResourceNotFoundException: ['not_found', false],
  ThrottlingException: ['quota', true],
  ThrottledException: ['quota', true],
  ServiceQuotaExceededException: ['quota', false],
  ConflictException: ['busy', true],
  RetryableConflictException: ['busy', true],
  InternalServerException: ['unavailable', true],
  ServiceUnavailableException: ['unavailable', true],
  TimeoutError: ['unavailable', true],
  AbortError: ['unavailable', false],
};

const BY_STATUS: Record<number, MappedError> = {
  401: ['auth', false],
  403: ['auth', false],
  404: ['not_found', false],
  429: ['quota', true],
  500: ['unavailable', true],
  502: ['unavailable', true],
  503: ['unavailable', true],
  504: ['unavailable', true],
};

/** An SDK failure as the port's typed error, by exception class name, then HTTP status. */
export const toProviderError = providerErrorMapper({
  label: 'AgentCore',
  parse: (err) => {
    const shape = ErrorShapeSchema.safeParse(err);
    return shape.success ? shape.data : undefined;
  },
  getName: (e) => e.name,
  getStatus: (e) => e.$metadata?.httpStatusCode,
  byName: BY_NAME,
  byStatus: BY_STATUS,
  describe: (e) => `AgentCore ${e.name}: ${e.message}`,
});

/** Whether an SDK failure means the session does not exist. */
export function isGone(err: unknown): boolean {
  return isGoneWith(err, toProviderError);
}
