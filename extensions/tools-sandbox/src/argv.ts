// `sandbox_inspect` arguments → a fixed plan (plan 08 Task 1.5.2). The ONLY
// way a command string is built: one template per op, every argument quoted
// one word at a time (`shellWord`, the seed clone's own quoting, imported from
// extensions/execution-sandbox/src/seed.ts). Nothing the model sends is passed
// on as a command; an unknown op, an unknown key or a bad value is
// `input_invalid` before any provider call. There is no op that writes.
// Pinned by `__tests__/argv.test.ts` (exact strings and a table of refusals).
//
// The git flags exist because a repository in the box is untrusted: its
// config can name programs git runs (fsmonitor, a hook, external diff and
// textconv drivers, a pager, gpg for signatures, clean/smudge filters).
// Verified against real git 2.50.1 on 2026-11-29 with a repo that set every
// one of those to a marker program: each fired under plain `git status|diff|
// log`, none fired under `GIT_READ_ENV` + `GIT_READ_FLAGS` (record in the plan,
// Task 1.5.2). Filter drivers have per-name keys no `-c` can blank in advance,
// so a repo that configures any `filter.*` is refused up front (`gitGuard`).
// The same set is pinned on the fake provider by `__tests__/git-flags.test.ts`.
// These commands run inside the provider's box, never on the host.

import {
  type InspectAction,
  type InspectGuard,
  type InspectResolve,
  shellWord,
} from '@ethosagent/execution-sandbox';

export const INSPECT_OPS = ['ls', 'cat', 'tail', 'git', 'activity'] as const;
export const INSPECT_GIT = ['status', 'diff', 'log'] as const;
export type InspectOp = (typeof INSPECT_OPS)[number];

/** Constants, not config keys (maintainer decision, plan 08 open question). */
export const INSPECT_LIMITS = {
  catDefaultBytes: 64 * 1024,
  catMaxBytes: 256 * 1024,
  tailDefault: 50,
  tailMax: 500,
  gitLogDefault: 10,
  gitLogMax: 100,
  lsMaxEntries: 500,
  activityDefault: 50,
  /** Output chars an exec returns before it is cut (the tool's `maxResultChars` also applies). */
  execMaxChars: 100_000,
} as const;

/** Never read, even inside the root: a process's `environ` can hold a bound secret. */
export const PATH_DENY = ['/proc', '/sys', '/dev'] as const;

/** Environment for every git invocation (see the header). */
export const GIT_READ_ENV = [
  'GIT_CONFIG_NOSYSTEM=1',
  'GIT_CONFIG_GLOBAL=/dev/null',
  'GIT_CONFIG_COUNT=0',
  'GIT_OPTIONAL_LOCKS=0',
  'GIT_TERMINAL_PROMPT=0',
  'GIT_PAGER=cat',
  'PAGER=cat',
  'GIT_EXTERNAL_DIFF=',
] as const;

/** Global options before the git subcommand (see the header). */
export const GIT_READ_FLAGS = [
  '--no-pager',
  '-c core.fsmonitor=false',
  '-c core.pager=cat',
  '-c core.hooksPath=/dev/null',
  '-c core.attributesFile=/dev/null',
  '-c diff.external=',
  '-c diff.ignoreSubmodules=all',
  '-c log.showSignature=false',
] as const;

/** A validated request: the key, whether to wake it, and the fixed plan the inspector runs. */
export type Planned =
  | { ok: true; workspace: string; wake: boolean; plan: InspectAction }
  | { ok: false; field: string; error: string };

/** NUL and the other C0 controls, and DEL: never in a path the tool passes on. */
const hasControlChar = (s: string) =>
  [...s].some((c) => c.charCodeAt(0) < 0x20 || c.charCodeAt(0) === 0x7f);

/** True when `path` is absolute, normalised, inside `root` and not under a denied prefix. */
export function pathAllowed(path: string, root: string): boolean {
  if (!path.startsWith('/') || hasControlChar(path)) return false;
  const segs = path.split('/').slice(1);
  if (segs.some((s) => s === '..' || s === '.' || s === '')) return false;
  const inside = path === root || path.startsWith(root.endsWith('/') ? root : `${root}/`);
  const denied = PATH_DENY.some((d) => path === d || path.startsWith(`${d}/`));
  return inside && !denied;
}

const resolveOf = (path: string, root: string): InspectResolve => ({
  command: `realpath -e -- ${shellWord(path)}`,
  accept: (resolved) => pathAllowed(resolved, root),
});

/** The env prefix and git global options for a repository at `dir` (its work tree and `.git`). */
export function gitPrefix(dir: string): string {
  const env = [
    ...GIT_READ_ENV,
    `GIT_DIR=${shellWord(`${dir}/.git`)}`,
    `GIT_WORK_TREE=${shellWord(dir)}`,
  ];
  return `${env.join(' ')} git ${GIT_READ_FLAGS.join(' ')}`;
}

/** Refuses a repo that configures any filter driver (its clean/process program runs on status and diff). */
export function gitGuard(dir: string): InspectGuard {
  return {
    command: `${gitPrefix(dir)} config --name-only --get-regexp ${shellWord('^filter\\.')}`,
    verdict: (code) =>
      code === 0
        ? 'the repository configures a git filter driver, which git would run; refused'
        : null,
  };
}

const KEYS = new Set(['workspace', 'op', 'path', 'lines', 'git', 'stat', 'wake', 'maxBytes']);

const bad = (field: string, error: string): Planned => ({ ok: false, field, error });

function count(v: unknown, field: string, def: number, max: number): number | Planned {
  if (v === undefined) return def;
  if (typeof v !== 'number' || !Number.isInteger(v) || v < 1 || v > max) {
    return bad(field, `${field} must be a whole number from 1 to ${max}`);
  }
  return v;
}

/**
 * Validate raw tool arguments and build the plan. `root` is the box's workspace root
 * (`SANDBOX_WORKSPACE_ROOT`), `gitDir` the default repository, `bufferLines` the live
 * `execution.sandbox.activity.bufferLines`.
 */
export function planInspect(
  raw: unknown,
  ctx: { root: string; gitDir: string; bufferLines: number },
): Planned {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    return bad('args', 'arguments must be an object');
  }
  const a = raw as Record<string, unknown>;
  for (const k of Object.keys(a)) if (!KEYS.has(k)) return bad(k, `unknown argument ${k}`);
  if (typeof a.workspace !== 'string' || !/^[a-z]+:[^\s\0]{1,200}$/.test(a.workspace)) {
    return bad('workspace', 'workspace must be a workspace key such as goal:<id>');
  }
  if (typeof a.op !== 'string' || !(INSPECT_OPS as readonly string[]).includes(a.op)) {
    return bad('op', `op must be one of ${INSPECT_OPS.join(', ')}`);
  }
  for (const k of ['wake', 'stat'] as const) {
    if (a[k] !== undefined && typeof a[k] !== 'boolean')
      return bad(k, `${k} must be true or false`);
  }
  const op = a.op as InspectOp;
  const workspace = a.workspace;
  const ok = (plan: InspectAction): Planned => ({
    ok: true,
    workspace,
    wake: a.wake === true,
    plan,
  });
  const pathArg = (def?: string): string | Planned => {
    const p = a.path ?? def;
    if (typeof p !== 'string' || p === '') return bad('path', `${op} needs an absolute path`);
    if (!pathAllowed(p, ctx.root)) {
      return bad(
        'path',
        `path must be absolute and inside ${ctx.root} (no .., no /proc, /sys, /dev)`,
      );
    }
    return p;
  };

  if (op === 'activity') {
    const n = count(
      a.lines,
      'lines',
      Math.min(INSPECT_LIMITS.activityDefault, ctx.bufferLines),
      ctx.bufferLines,
    );
    if (typeof n !== 'number') return n;
    return ok({ type: 'activity', lines: n });
  }
  if (op === 'git') {
    if (typeof a.git !== 'string' || !(INSPECT_GIT as readonly string[]).includes(a.git)) {
      return bad('git', `git must be one of ${INSPECT_GIT.join(', ')}`);
    }
    const dir = pathArg(ctx.gitDir);
    if (typeof dir !== 'string') return dir;
    const g = gitPrefix(dir);
    let command: string;
    if (a.git === 'log') {
      const n = count(a.lines, 'lines', INSPECT_LIMITS.gitLogDefault, INSPECT_LIMITS.gitLogMax);
      if (typeof n !== 'number') return n;
      command = `${g} log -n ${shellWord(String(n))} --oneline --no-show-signature`;
    } else if (a.git === 'status') {
      command = `${g} status --porcelain=v1 --ignore-submodules=all`;
    } else {
      const stat = a.stat === true ? ' --stat' : '';
      command = `${g} diff --no-ext-diff --no-textconv --ignore-submodules=all${stat}`;
    }
    return ok({
      type: 'exec',
      command,
      resolve: resolveOf(dir, ctx.root),
      guard: gitGuard(dir),
      maxChars: INSPECT_LIMITS.execMaxChars,
    });
  }
  const path = pathArg(op === 'ls' ? ctx.root : undefined);
  if (typeof path !== 'string') return path;
  if (op === 'cat') {
    const max = count(
      a.maxBytes,
      'maxBytes',
      INSPECT_LIMITS.catDefaultBytes,
      INSPECT_LIMITS.catMaxBytes,
    );
    if (typeof max !== 'number') return max;
    return ok({ type: 'read', path, resolve: resolveOf(path, ctx.root), maxBytes: max });
  }
  if (op === 'tail') {
    const n = count(a.lines, 'lines', INSPECT_LIMITS.tailDefault, INSPECT_LIMITS.tailMax);
    if (typeof n !== 'number') return n;
    return ok({
      type: 'exec',
      command: `tail -n ${shellWord(String(n))} -- ${shellWord(path)}`,
      resolve: resolveOf(path, ctx.root),
      maxChars: INSPECT_LIMITS.execMaxChars,
    });
  }
  return ok({
    type: 'exec',
    command: `ls -la -- ${shellWord(path)}`,
    resolve: resolveOf(path, ctx.root),
    maxChars: INSPECT_LIMITS.execMaxChars,
    // `ls -la` prints a `total` line first, then at most `lsMaxEntries` entries.
    maxLines: INSPECT_LIMITS.lsMaxEntries + 1,
  });
}
