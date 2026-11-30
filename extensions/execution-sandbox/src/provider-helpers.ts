// Provider-agnostic helpers for `SandboxProvider` adapters (plan 08 Task 1.1, lifted from
// @ethosagent/execution-e2b so Wave 2's callback-style SDKs reuse them). Pure; pinned by
// `__tests__/provider-helpers.test.ts`.

import type { CredentialProxyRule, ExecChunk, Logger } from '@ethosagent/types';
import { SandboxProviderError } from '@ethosagent/types';
import { SANDBOX_WORKSPACE_ROOT } from './workspace-root';

/** Where a callback-style SDK run pushes its output. */
export interface ExecSink {
  stdout(data: string): void;
  stderr(data: string): void;
}

/**
 * An SDK that reports output through `onStdout`/`onStderr` callbacks and resolves with the exit
 * code, as the port's chunk stream: every callback chunk in order, then one `exit` chunk. A
 * rejected run rethrows through `mapError` (the SDK error as the port's typed error) after the
 * chunks already pushed. Nothing starts until the stream is iterated.
 */
export function callbackStreamToChunks(
  start: (sink: ExecSink) => Promise<{ exitCode: number }>,
  mapError: (err: unknown) => unknown = (err) => err,
): AsyncIterable<ExecChunk> {
  return (async function* (): AsyncGenerator<ExecChunk> {
    const queue: ExecChunk[] = [];
    let wake: (() => void) | undefined;
    let done = false;
    let exitCode = -1;
    let failure: unknown;
    let failed = false;
    const push = (chunk: ExecChunk) => {
      queue.push(chunk);
      wake?.();
    };
    const running = Promise.resolve()
      .then(() =>
        start({
          stdout: (data) => push({ stream: 'stdout', data }),
          stderr: (data) => push({ stream: 'stderr', data }),
        }),
      )
      .then(
        (r) => {
          exitCode = r.exitCode;
        },
        (err: unknown) => {
          failed = true;
          failure = err;
        },
      )
      .finally(() => {
        done = true;
        wake?.();
      });
    for (;;) {
      for (let next = queue.shift(); next; next = queue.shift()) yield next;
      if (done) break;
      await new Promise<void>((r) => {
        wake = r;
      });
      wake = undefined;
    }
    await running;
    if (failed) throw mapError(failure);
    yield { stream: 'exit', code: exitCode };
  })();
}

/**
 * `make()` once, shared by every caller while it is pending or resolved; a rejection is not
 * kept, so the next call tries again (a client built from a vault key that was not set yet).
 */
export function memoizeUntilReject<T>(make: () => Promise<T>): () => Promise<T> {
  let pending: Promise<T> | undefined;
  return () => {
    if (pending) return pending;
    const p = make();
    pending = p;
    p.catch(() => {
      if (pending === p) pending = undefined;
    });
    return p;
  };
}

/** What Zod's `safeParse` returns, structurally (this package does not depend on Zod). */
export interface SafeParser<T> {
  safeParse(value: unknown): { success: true; data: T } | { success: false };
}

/**
 * A provider's Zod narrowing at its SDK/REST boundary, bound to its display name: a value that
 * does not match is refused as `unknown` ("<provider> returned an unexpected <what>"), never cast.
 */
export function narrowFor(provider: string) {
  return <T>(schema: SafeParser<T>, value: unknown, what: string): T => {
    const r = schema.safeParse(value);
    if (r.success) return r.data;
    throw new SandboxProviderError('unknown', false, `${provider} returned an unexpected ${what}`);
  };
}

/** Whether a failure (mapped through `toError` first, when given) means the box does not exist. */
export function isGone(err: unknown, toError?: (err: unknown) => SandboxProviderError): boolean {
  const e = toError ? toError(err) : err;
  return e instanceof SandboxProviderError && e.code === 'not_found';
}

/**
 * The `call` every adapter wraps an SDK call in: the client from `clientNow` (its own failure is
 * already typed and passes through), the call's failure mapped by `toError`.
 */
export function callWith<C>(
  clientNow: () => Promise<C>,
  toError: (err: unknown) => SandboxProviderError,
): <T>(fn: (c: C) => Promise<T>) => Promise<T> {
  return async (fn) => {
    const c = await clientNow();
    try {
      return await fn(c);
    } catch (err) {
      throw toError(err);
    }
  };
}

/** A port error code and whether it is retryable. */
export type MappedError = readonly [SandboxProviderError['code'], boolean];

export interface ProviderErrorTables<S> {
  /** The provider's name for an error it cannot read: `<label>: <String(err)>`. */
  label: string;
  /** The error's shape, or `undefined` when it has none this provider knows. */
  parse(err: unknown): S | undefined;
  /** The key into `byName` (an SDK class name, an API error code). */
  getName?(shape: S): string | undefined;
  /** The key into `byStatus` (an HTTP status, a gRPC code). */
  getStatus?(shape: S): number | undefined;
  byName?: Readonly<Record<string, MappedError>>;
  byStatus?: Readonly<Record<number, MappedError>>;
  /** A status >= 500 not in `byStatus` is a retryable `unavailable`. */
  serverErrorsRetry?: boolean;
  /** The typed error's message. */
  describe(shape: S): string;
}

function lookup<K extends string | number>(
  table: Readonly<Record<K, MappedError>> | undefined,
  key: K | undefined,
): MappedError | undefined {
  return table && key !== undefined && Object.hasOwn(table, key) ? table[key] : undefined;
}

/**
 * An adapter's `toProviderError`: a `SandboxProviderError` passes through; otherwise the error's
 * name, then its status, picks the code (`unknown`, not retryable, when neither is listed).
 */
export function providerErrorMapper<S>(
  t: ProviderErrorTables<S>,
): (err: unknown) => SandboxProviderError {
  return (err) => {
    if (err instanceof SandboxProviderError) return err;
    const shape = t.parse(err);
    if (shape === undefined) {
      return new SandboxProviderError('unknown', false, `${t.label}: ${String(err)}`);
    }
    const status = t.getStatus?.(shape);
    const hit =
      lookup(t.byName, t.getName?.(shape)) ??
      lookup(t.byStatus, status) ??
      (t.serverErrorsRetry && status !== undefined && status >= 500
        ? (['unavailable', true] as const)
        : undefined);
    const [code, retryable] = hit ?? ['unknown', false];
    return new SandboxProviderError(code, retryable, t.describe(shape));
  };
}

/** `Number`/`Date.parse` output as a creation time; unreadable (NaN, 0, negative) counts as `now`. */
export function createdAtOrNow(parsed: number | undefined, now: number): number {
  return parsed !== undefined && Number.isFinite(parsed) && parsed > 0 ? parsed : now;
}

/**
 * Whether a listed box carries every wanted tag. Every adapter's `list` filters again with it:
 * the orphan reaper destroys what `list` returns, so a server that ignored the tag query must
 * never hand it another deployment's box.
 */
export function matchesTags(
  have: Readonly<Record<string, string>> | null | undefined,
  want: Readonly<Record<string, string>>,
): boolean {
  return Object.entries(want).every(([k, v]) => have?.[k] === v);
}

export interface EnsureWorkspaceRootOptions {
  /** Runs one shell command line in the new box. */
  run(command: string): Promise<{ exitCode: number }>;
  /** The command; default `mkdir -p <SANDBOX_WORKSPACE_ROOT>`. */
  command?: string;
  /** Removes the box (delete, terminate, stop): the manager never learns its id. */
  cleanup(): Promise<void>;
  logger: Logger;
  /** Prefix of the cleanup warning, e.g. `daytona: delete`. */
  cleanupLabel: string;
  /** The box's id in the warning, e.g. `{ sandboxId }`. */
  ids: Record<string, string>;
  /** Maps the failure thrown to the caller. */
  toError(err: unknown): unknown;
}

/**
 * Every exec defaults its cwd to the workspace root, which a fresh box may lack: make it once at
 * create, before the seed or any exec. A box that cannot get one is removed (a failed removal is
 * logged) and the create fails.
 */
export async function ensureWorkspaceRoot(o: EnsureWorkspaceRootOptions): Promise<void> {
  try {
    const r = await o.run(o.command ?? `mkdir -p ${SANDBOX_WORKSPACE_ROOT}`);
    if (r.exitCode !== 0) {
      throw new Error(`mkdir -p ${SANDBOX_WORKSPACE_ROOT} exited ${r.exitCode}`);
    }
  } catch (err) {
    await o.cleanup().catch((cleanupErr: unknown) => {
      o.logger.warn(`${o.cleanupLabel} after a failed workspace mkdir failed`, {
        ...o.ids,
        error: String(cleanupErr),
      });
    });
    throw o.toError(err);
  }
}

/** The most output a non-streaming exec keeps per stream (stdout, stderr), in UTF-16 units. */
export const EXEC_OUTPUT_CAP = 8 * 1024 * 1024;

/** Appended to a stream cut at `EXEC_OUTPUT_CAP`. */
export const EXEC_TRUNCATION_MARKER = '\n[ethos: output truncated at 8 MiB]\n';

/**
 * A sink that keeps at most `cap` characters per stream, then one truncation marker; what comes
 * after is dropped. For adapters whose SDK returns a command's whole output at once.
 */
export function cappedSink(sink: ExecSink, cap: number = EXEC_OUTPUT_CAP): ExecSink {
  const left = { stdout: cap, stderr: cap };
  const cut = { stdout: false, stderr: false };
  const push = (stream: 'stdout' | 'stderr', data: string) => {
    if (cut[stream] || data === '') return;
    if (data.length <= left[stream]) {
      left[stream] -= data.length;
      sink[stream](data);
      return;
    }
    const head = data.slice(0, left[stream]);
    left[stream] = 0;
    cut[stream] = true;
    sink[stream](head + EXEC_TRUNCATION_MARKER);
  };
  return { stdout: (d) => push('stdout', d), stderr: (d) => push('stderr', d) };
}

/**
 * Each credential-proxy rule host's headers, several rules on one host merged into one object
 * (plan 08 Wave 4): the shape every native adapter turns into its vendor's per-host rule.
 */
export function rulesByHost(
  rules: readonly CredentialProxyRule[],
): Record<string, Record<string, string>> {
  const byHost: Record<string, Record<string, string>> = {};
  for (const r of rules) {
    for (const host of r.hosts) byHost[host] = { ...byHost[host], [r.header]: r.value };
  }
  return byHost;
}

/**
 * A failed `bindCredentialProxy` as the port's error: the mapped code (`unknown` becomes
 * `unsupported`) and retryability, and a message naming the hosts and the code only, never the
 * SDK's own message (it could echo the payload, which carries the header values).
 */
export function proxyBindError(
  provider: string,
  mapped: SandboxProviderError,
  rules: readonly CredentialProxyRule[],
): SandboxProviderError {
  const hosts = [...new Set(rules.flatMap((r) => r.hosts))].join(', ') || 'no host';
  return new SandboxProviderError(
    mapped.code === 'unknown' ? 'unsupported' : mapped.code,
    mapped.retryable,
    `${provider} could not bind the credential proxy for ${hosts} (${mapped.code})`,
  );
}
