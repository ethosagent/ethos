// Git seeding engine (plan 08 S7, O7). Vendor-neutral, and it never calls a
// provider: the lifecycle manager hands it an `exec` and a `capture` closure
// for the one box being created (single owner, plan 08 S4).
//
// On first create of a workspace:
//   1. `prepare` resolves `ref` to a commit on the host (`resolveRemoteRef`):
//      40-hex is itself; an https URL is read over git smart HTTP; ssh/scp is
//      unresolved.
//   2. A resolved commit with an unexpired seed snapshot (and a provider with
//      `capabilities.snapshot`) → the box starts `fromSnapshot`, then `apply`
//      fetches and checks out the ref. No clone.
//   3. Otherwise `apply` clones; then, when the commit is resolved and the
//      provider can snapshot, it runs the no-credential check and captures a
//      seed snapshot only if the check passes (else a `seed_capture_refused`
//      event).
//
// The token reaches the box only through one exec's env (`ETHOS_GIT_TOKEN`),
// read by a `-c credential.helper` that applies to that invocation only.
// Pinned by the contract kit's `seed-no-credential-persists` case
// (src/conformance.ts) and its negative control
// (`__tests__/conformance-negative.test.ts`).
//
// Limitation: ssh URLs and hosts that do not speak smart HTTP never reuse a
// seed snapshot; they always clone.

import type { SandboxCapabilities } from '@ethosagent/types';
import { shortHash } from './hash';
import type { SeedSnapshotRow } from './ledger-port';
import { scrubInjected } from './secret-scrub';
import { SANDBOX_WORKSPACE_ROOT } from './workspace-root';

export interface SeedCommandInput {
  url: string;
  ref: string;
  depth: number;
  dir: string;
}

/** How a clone and a reuse fetch are spelled. A test seam: the negative control swaps `clone`. */
export interface SeedCommands {
  clone(input: SeedCommandInput): string;
  fetchCheckout(input: SeedCommandInput): string;
}

export type ResolveRemoteRef = (
  url: string,
  ref: string,
  token: string | undefined,
) => Promise<string | null>;

export interface SeedOptions {
  url: string;
  ref: string;
  depth?: number;
  dir?: string;
  reuseSnapshot?: boolean;
  /** The clone token, resolved from the vault per create; absent for a public repo. */
  token?: () => Promise<string | undefined>;
  /** Host-side ref resolution; defaults to git smart HTTP over `fetch`. */
  resolveRemoteRef?: ResolveRemoteRef;
  fetch?: typeof fetch;
  /**
   * Seed snapshot lifetime (`execution.sandbox.snapshotTtlHours`, live: a getter is read per
   * capture); null = until deleted. The ledger row expires at the sooner of this and the
   * provider's own expiry, so a provider whose snapshots never expire (`capabilities.snapshotTtlMs: null`) still stops being
   * reused after the TTL. The remote image stays: the port has no snapshot-delete method.
   */
  snapshotTtlMs?: number | null | (() => number | null);
  commands?: Partial<SeedCommands>;
}

export interface SeedPrep {
  commit: string | null;
  urlHash: string;
  token: string | undefined;
  fromSnapshot?: string;
}

export interface SeedExecResult {
  code: number;
  stdout: string;
  stderr: string;
}

export interface SeedApplyContext {
  prep: SeedPrep;
  /** The provider name the snapshot row is recorded under. */
  provider: string;
  capabilities: SandboxCapabilities;
  exec(cmd: string, env: Record<string, string>): Promise<SeedExecResult>;
  /** Present only when the provider can snapshot. */
  capture?: (ttlMs: number | null) => Promise<{ snapshotRef: string; expiresAt: number | null }>;
  record(row: SeedSnapshotRow): void;
  event(kind: string, ok: boolean, detail: string | null): void;
  now(): number;
}

export interface SeedOutcome {
  cloned: boolean;
  reused: boolean;
  captured: boolean;
}

export class SandboxSeedError extends Error {
  readonly code = 'SANDBOX_SEED_FAILED';
  constructor(message: string) {
    super(message);
    this.name = 'SandboxSeedError';
  }
}

const SHA_RE = /^[0-9a-f]{40}$/;

/** Why a seed URL is refused at config parse; null when it is acceptable. */
export function seedUrlError(url: string): string | null {
  if (/^https:\/\/[^/]*@/i.test(url)) {
    return 'execution.sandbox.seed.git.url must not carry credentials; bind a token instead';
  }
  if (/^https:\/\/[^\s]+$/i.test(url) || /^ssh:\/\/[^\s]+$/i.test(url)) return null;
  if (/^[A-Za-z0-9._-]+@[A-Za-z0-9.-]+:[^\s]+$/.test(url)) return null;
  return 'execution.sandbox.seed.git.url must be https://, ssh:// or scp form (user@host:path)';
}

export function seedUrlHash(url: string): string {
  return shortHash(url, 32);
}
/** One single-quoted shell word: nothing inside expands; a `'` is written as `'\''`. */
/** One single-quoted shell word: nothing inside expands; a `'` is written as `'\\''`. */
export function shellQuote(s: string): string {
  return `'${s.replace(/'/g, `'\\''`)}'`;
}

/** One double-quoted shell word; `"`, `\`, `$` and backtick are escaped. */
export function shellWord(s: string): string {
  return `"${s.replace(/["\\$`]/g, '\\$&')}"`;
}

/** Reads the token from this exec's env only; `-c` is never written to .git/config. */
export const CREDENTIAL_HELPER =
  '!f() { test "$1" = get && printf "username=x-access-token\\npassword=%s\\n" "$ETHOS_GIT_TOKEN"; }; f';

const GIT = `GIT_TERMINAL_PROMPT=0 git -c credential.helper= \\\n  -c 'credential.helper=${CREDENTIAL_HELPER}'`;

export const DEFAULT_SEED_COMMANDS: SeedCommands = {
  clone({ url, ref, depth, dir }) {
    const sha = SHA_RE.test(ref);
    const branch = sha ? '' : ` --branch ${shellWord(ref)}`;
    const clone = `${GIT} \\\n  clone --depth ${shellWord(String(depth))}${branch} -- ${shellWord(url)} ${shellWord(dir)}`;
    return sha
      ? `${clone} && ${DEFAULT_SEED_COMMANDS.fetchCheckout({ url, ref, depth, dir })}`
      : clone;
  },
  fetchCheckout({ ref, depth, dir }) {
    const inDir = `GIT_TERMINAL_PROMPT=0 git -C ${shellWord(dir)} -c credential.helper= \\\n  -c 'credential.helper=${CREDENTIAL_HELPER}'`;
    return `${inDir} \\\n  fetch --depth ${shellWord(String(depth))} origin ${shellWord(ref)} && git -C ${shellWord(dir)} checkout --detach FETCH_HEAD`;
  },
};

/** pkt-line payloads (git protocol v0/v1), flush packets skipped. */
export function parsePktLines(body: string): string[] {
  const out: string[] = [];
  let i = 0;
  while (i + 4 <= body.length) {
    const len = Number.parseInt(body.slice(i, i + 4), 16);
    if (Number.isNaN(len)) break;
    if (len === 0) {
      i += 4;
      continue;
    }
    out.push(body.slice(i + 4, i + len).replace(/\n$/, ''));
    i += len;
  }
  return out;
}

/** The commit `ref` names in an `info/refs` advertisement, or null. */
export function refFromAdvertisement(lines: readonly string[], ref: string): string | null {
  const refs = new Map<string, string>();
  for (const line of lines) {
    if (line.startsWith('#')) continue;
    const m = /^([0-9a-f]{40}) ([^\0\s]+)/.exec(line);
    if (m?.[1] && m[2]) refs.set(m[2], m[1]);
  }
  for (const name of [`refs/heads/${ref}`, `refs/tags/${ref}^{}`, `refs/tags/${ref}`, ref]) {
    const sha = refs.get(name);
    if (sha) return sha;
  }
  return null;
}

/** Resolve `ref` on the host. 40-hex → itself; https → smart HTTP; anything else → null. */
export async function resolveRemoteRef(
  url: string,
  ref: string,
  token: string | undefined,
  fetchFn: typeof fetch,
): Promise<string | null> {
  if (SHA_RE.test(ref)) return ref;
  if (!/^https:\/\//i.test(url)) return null;
  const headers: Record<string, string> = {};
  if (token) {
    headers.Authorization = `Basic ${Buffer.from(`x-access-token:${token}`).toString('base64')}`;
  }
  const res = await fetchFn(`${url.replace(/\/+$/, '')}/info/refs?service=git-upload-pack`, {
    headers,
  });
  if (!res.ok) return null;
  return refFromAdvertisement(parsePktLines(await res.text()), ref);
}

const USERINFO_RE = /^[a-z][a-z0-9+.-]*:\/\/[^/]*@/i;

export interface SeedEngine {
  readonly options: Readonly<
    Required<Pick<SeedOptions, 'url' | 'ref' | 'depth' | 'dir' | 'reuseSnapshot'>>
  >;
  prepare(ctx: {
    capabilities: SandboxCapabilities;
    lookup(urlHash: string, commit: string): SeedSnapshotRow | null;
  }): Promise<SeedPrep>;
  apply(ctx: SeedApplyContext): Promise<SeedOutcome>;
}

export function createSeedEngine(opts: SeedOptions): SeedEngine {
  const urlError = seedUrlError(opts.url);
  if (urlError) throw new SandboxSeedError(urlError);
  const options = {
    url: opts.url,
    ref: opts.ref,
    depth: opts.depth ?? 1,
    dir: opts.dir ?? `${SANDBOX_WORKSPACE_ROOT}/repo`,
    reuseSnapshot: opts.reuseSnapshot ?? true,
  };
  const commands: SeedCommands = { ...DEFAULT_SEED_COMMANDS, ...opts.commands };
  const resolve: ResolveRemoteRef =
    opts.resolveRemoteRef ??
    ((url, ref, token) => resolveRemoteRef(url, ref, token, opts.fetch ?? globalThis.fetch));
  const input: SeedCommandInput = options;
  const canReuse = (c: SandboxCapabilities) => c.snapshot && c.hibernate !== 'none';

  return {
    options,
    async prepare({ capabilities, lookup }) {
      const token = await opts.token?.();
      const urlHash = seedUrlHash(options.url);
      const commit = await resolve(options.url, options.ref, token);
      const prep: SeedPrep = { commit, urlHash, token };
      if (commit && options.reuseSnapshot && canReuse(capabilities)) {
        const row = lookup(urlHash, commit);
        if (row) prep.fromSnapshot = row.snapshotRef;
      }
      return prep;
    },

    async apply(ctx) {
      const { prep } = ctx;
      const env: Record<string, string> = prep.token ? { ETHOS_GIT_TOKEN: prep.token } : {};
      const scrub = (s: string) =>
        prep.token ? scrubInjected(s, { ETHOS_GIT_TOKEN: prep.token }) : s;
      const reused = prep.fromSnapshot !== undefined;
      const cmd = reused ? commands.fetchCheckout(input) : commands.clone(input);
      const r = await ctx.exec(cmd, env);
      if (r.code !== 0) {
        const detail = scrub(r.stderr || r.stdout)
          .trim()
          .slice(0, 500);
        ctx.event(reused ? 'seed_fetch' : 'seed_clone', false, detail);
        throw new SandboxSeedError(
          `git ${reused ? 'fetch' : 'clone'} of the seed repo failed: ${detail}`,
        );
      }
      ctx.event(reused ? 'seed_fetch' : 'seed_clone', true, null);
      if (reused || !prep.commit || !ctx.capture || !canReuse(ctx.capabilities)) {
        return { cloned: !reused, reused, captured: false };
      }
      const problem = await credentialProblem(ctx, prep, options.dir);
      if (problem) {
        ctx.event('seed_capture_refused', false, problem);
        return { cloned: true, reused: false, captured: false };
      }
      const ttl =
        typeof opts.snapshotTtlMs === 'function' ? opts.snapshotTtlMs() : opts.snapshotTtlMs;
      const snap = await ctx.capture(ttl ?? null);
      const now = ctx.now();
      const capped = ttl === null || ttl === undefined ? null : now + ttl;
      ctx.record({
        provider: ctx.provider,
        urlHash: prep.urlHash,
        commitSha: prep.commit,
        snapshotRef: snap.snapshotRef,
        createdAt: now,
        expiresAt: minNullable(snap.expiresAt, capped),
      });
      ctx.event('seed_capture', true, null);
      return { cloned: true, reused: false, captured: true };
    },
  };
}

/** S6 case (b)–(d): no token in the workspace, no credential config, no userinfo on origin. */
async function credentialProblem(
  ctx: SeedApplyContext,
  prep: SeedPrep,
  dir: string,
): Promise<string | null> {
  if (prep.token) {
    const grep = await ctx.exec(`grep -rlF -e "$ETHOS_PROBE" ${SANDBOX_WORKSPACE_ROOT}`, {
      ETHOS_PROBE: prep.token,
    });
    if (grep.code !== 1) return 'the clone token is present in the workspace filesystem';
  }
  const cfg = await ctx.exec(`git -C ${shellWord(dir)} config --get-regexp 'credential\\..*'`, {});
  if (cfg.stdout.trim() !== '') return 'the clone left credential configuration in .git/config';
  const origin = await ctx.exec(`git -C ${shellWord(dir)} remote get-url origin`, {});
  if (origin.code !== 0 || USERINFO_RE.test(origin.stdout.trim())) {
    return 'the origin remote URL carries userinfo';
  }
  return null;
}

/** The sooner of two expiries; null stands for "never", so it loses to any time. */
function minNullable(a: number | null, b: number | null): number | null {
  if (a === null) return b;
  if (b === null) return a;
  return Math.min(a, b);
}
