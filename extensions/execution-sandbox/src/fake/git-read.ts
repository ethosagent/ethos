// Read-only git for the fake provider (plan 08 Task 1.5.2): `status`, `diff`,
// `log` and `config --name-only --get-regexp`, plus a model of every way the
// repository's own configuration can make those commands run a program.
// Real git was checked on 2026-11-29 (git 2.50.1, a repo whose .git/config set
// each of these; recorded in the plan, Task 1.5.2): each hazard below runs
// under plain `git status|diff|log` and none runs under the inspector's flag
// set (`GIT_READ_ENV` + `GIT_READ_FLAGS`, extensions/tools-sandbox/src/argv.ts).
// The model is stricter than git where git needs a terminal (a pager runs
// here without one), so it fails closed. Hazards, by the setting that closes it:
//
//   core.fsmonitor (status, diff)          -c core.fsmonitor=false
//   post-index-change hook (status)        GIT_OPTIONAL_LOCKS=0, -c core.hooksPath=/dev/null
//   filter.<x>.clean|process (status, diff) refused up front: `config --get-regexp ^filter\.`
//   diff.external / GIT_EXTERNAL_DIFF      --no-ext-diff, -c diff.external=, GIT_EXTERNAL_DIFF=
//   diff.<x>.command (diff)                --no-ext-diff
//   diff.<x>.textconv (diff)               --no-textconv
//   core.pager / pager.<cmd> / GIT_PAGER   --no-pager, -c core.pager=cat, GIT_PAGER=cat
//   log.showSignature + gpg.program (log)  -c log.showSignature=false, --no-show-signature
//   global / system config                 GIT_CONFIG_GLOBAL=/dev/null, GIT_CONFIG_NOSYSTEM=1
//
// A hazard "runs" by passing its command to `ctx.run`, the fake shell, so a
// test plants `touch /workspace/PWNED` and asserts the file never appears.

import { posix } from 'node:path';
import type { FakeFs } from './fs';

export interface GitReadCtx {
  fs: FakeFs;
  env: Record<string, string>;
  /** Work tree (`-C`, or `GIT_WORK_TREE`). */
  repo: string;
  /** `-c key=value` in order, keys lower-cased. */
  overrides: Array<[string, string]>;
  /** The files at HEAD, when the repo was cloned from a fake remote. */
  head: { sha: string; files: Record<string, string> } | null;
  run(cmd: string): void;
}

interface Result {
  stdout: string;
  stderr: string;
  code: number;
}

/** `section[.sub].key value` pairs of one config file, keys lower-cased (subsection kept). */
export function parseGitConfig(text: string): Array<[string, string]> {
  const out: Array<[string, string]> = [];
  let section = '';
  for (const raw of text.split('\n')) {
    const line = raw.trim();
    const sec = /^\[([^\s\]"]+)(?:\s+"([^"]*)")?\]$/.exec(line);
    if (sec) {
      section = sec[2] !== undefined ? `${sec[1]?.toLowerCase()}.${sec[2]}` : (sec[1] ?? '');
      continue;
    }
    const kv = /^([A-Za-z0-9-]+)\s*=\s*(.*)$/.exec(line);
    if (kv && section) out.push([`${section}.${(kv[1] ?? '').toLowerCase()}`, kv[2] ?? '']);
  }
  return out;
}

/** Every config entry, lowest precedence first: system, global, local, then `-c`. */
function entries(ctx: GitReadCtx): Array<[string, string]> {
  const file = (p: string) => parseGitConfig(ctx.fs.readText(p) ?? '');
  const global = ctx.env.GIT_CONFIG_GLOBAL ?? `${ctx.env.HOME ?? '/root'}/.gitconfig`;
  const gitDir = ctx.env.GIT_DIR ?? posix.join(ctx.repo, '.git');
  return [
    ...(ctx.env.GIT_CONFIG_NOSYSTEM === '1' ? [] : file('/etc/gitconfig')),
    ...(global === '/dev/null' ? [] : file(global)),
    ...file(posix.join(gitDir, 'config')),
    ...ctx.overrides,
  ];
}

function get(ctx: GitReadCtx, key: string): string | undefined {
  let v: string | undefined;
  for (const [k, val] of entries(ctx)) if (k.toLowerCase() === key.toLowerCase()) v = val;
  return v;
}

const on = (v: string | undefined) => v !== undefined && v !== '' && v !== 'false';

/** `pattern attr=value` lines from the in-tree and `.git/info` attributes. */
function attributes(ctx: GitReadCtx): Array<{ suffix: string; attr: string; value: string }> {
  const gitDir = ctx.env.GIT_DIR ?? posix.join(ctx.repo, '.git');
  const text = [
    ctx.fs.readText(posix.join(ctx.repo, '.gitattributes')) ?? '',
    ctx.fs.readText(posix.join(gitDir, 'info/attributes')) ?? '',
  ].join('\n');
  const out: Array<{ suffix: string; attr: string; value: string }> = [];
  for (const line of text.split('\n')) {
    const [pattern, ...attrs] = line.trim().split(/\s+/);
    if (!pattern?.startsWith('*')) continue;
    for (const a of attrs) {
      const [attr, value] = a.split('=');
      if (attr && value) out.push({ suffix: pattern.slice(1), attr, value });
    }
  }
  return out;
}

interface Change {
  path: string;
  code: ' M' | ' D' | '??';
  before: string;
  after: string;
}

function changes(ctx: GitReadCtx): Change[] {
  const tracked = ctx.head?.files ?? {};
  const out: Change[] = [];
  const gitDir = posix.join(ctx.repo, '.git');
  for (const abs of ctx.fs.walk(ctx.repo)) {
    if (abs === gitDir || abs.startsWith(`${gitDir}/`)) continue;
    const rel = posix.relative(ctx.repo, abs);
    const now = ctx.fs.readText(abs) ?? '';
    const was = tracked[rel];
    if (was === undefined) out.push({ path: rel, code: '??', before: '', after: now });
    else if (was !== now) out.push({ path: rel, code: ' M', before: was, after: now });
  }
  for (const [rel, was] of Object.entries(tracked)) {
    if (!ctx.fs.isFile(posix.join(ctx.repo, rel))) {
      out.push({ path: rel, code: ' D', before: was, after: '' });
    }
  }
  return out.sort((a, b) => a.path.localeCompare(b.path));
}

/** Run every hazard the command would trigger under its flags and config. */
function hazards(ctx: GitReadCtx, sub: string, flags: Set<string>, noPager: boolean): void {
  const fsmonitor = get(ctx, 'core.fsmonitor');
  if ((sub === 'status' || sub === 'diff') && on(fsmonitor)) ctx.run(fsmonitor ?? '');
  if (sub === 'status' && ctx.env.GIT_OPTIONAL_LOCKS !== '0') {
    const hooks = get(ctx, 'core.hooksPath') ?? posix.join(ctx.repo, '.git/hooks');
    const hook = ctx.fs.readText(posix.join(hooks, 'post-index-change'));
    if (hook !== null) ctx.run(hook);
  }
  if (sub === 'status' || sub === 'diff') {
    for (const { attr, value } of attributes(ctx)) {
      if (attr !== 'filter') continue;
      for (const part of ['process', 'clean']) {
        const cmd = get(ctx, `filter.${value}.${part}`);
        if (on(cmd)) ctx.run(cmd ?? '');
      }
    }
  }
  if (sub === 'diff') {
    const external = ctx.env.GIT_EXTERNAL_DIFF ?? get(ctx, 'diff.external');
    if (!flags.has('--no-ext-diff') && on(external)) ctx.run(external ?? '');
    for (const { attr, value } of attributes(ctx)) {
      if (attr !== 'diff') continue;
      const textconv = get(ctx, `diff.${value}.textconv`);
      if (!flags.has('--no-textconv') && on(textconv)) ctx.run(textconv ?? '');
      const command = get(ctx, `diff.${value}.command`);
      if (!flags.has('--no-ext-diff') && on(command)) ctx.run(command ?? '');
    }
  }
  if (
    sub === 'log' &&
    !flags.has('--no-show-signature') &&
    get(ctx, 'log.showsignature') === 'true'
  ) {
    ctx.run(get(ctx, 'gpg.program') ?? 'gpg');
  }
  if (!noPager) {
    const pager = ctx.env.GIT_PAGER ?? get(ctx, `pager.${sub}`) ?? get(ctx, 'core.pager');
    if (on(pager) && pager !== 'cat') ctx.run(pager ?? '');
  }
}

/** `status`, `diff` or `log`, after their hazards; null for any other subcommand. */
export function runGitRead(
  sub: string,
  args: string[],
  ctx: GitReadCtx,
  noPager: boolean,
): Result | null {
  if (!['status', 'diff', 'log'].includes(sub)) return null;
  const gitDir = ctx.env.GIT_DIR ?? posix.join(ctx.repo, '.git');
  if (!ctx.fs.isDir(gitDir)) {
    return { stdout: '', stderr: 'fatal: not a git repository\n', code: 128 };
  }
  hazards(ctx, sub, new Set(args), noPager);
  const ok = (stdout: string): Result => ({ stdout, stderr: '', code: 0 });
  if (sub === 'status')
    return ok(
      changes(ctx)
        .map((c) => `${c.code} ${c.path}\n`)
        .join(''),
    );
  if (sub === 'log') {
    const n = Number(args[args.indexOf('-n') + 1] ?? 1);
    return ok(ctx.head && n > 0 ? `${ctx.head.sha.slice(0, 7)} seed\n` : '');
  }
  const tracked = changes(ctx).filter((c) => c.code !== '??');
  if (args.includes('--stat')) {
    const lines = tracked.map((c) => ` ${c.path} | ${c.after.split('\n').length} +-\n`);
    return ok(`${lines.join('')} ${tracked.length} files changed\n`);
  }
  const body = tracked.map((c) => {
    const minus = c.before
      ? c.before
          .replace(/\n$/, '')
          .split('\n')
          .map((l) => `-${l}\n`)
      : [];
    const plus = c.after
      ? c.after
          .replace(/\n$/, '')
          .split('\n')
          .map((l) => `+${l}\n`)
      : [];
    return `diff --git a/${c.path} b/${c.path}\n--- a/${c.path}\n+++ b/${c.path}\n${minus.join('')}${plus.join('')}`;
  });
  return ok(body.join(''));
}

/** `git config --name-only --get-regexp <re>` over every level, `-c` included. */
export function configNames(re: string, ctx: GitReadCtx): Result {
  const rx = new RegExp(re);
  const names = [...new Set(entries(ctx).map(([k]) => k))].filter((k) => rx.test(k));
  return { stdout: names.map((k) => `${k}\n`).join(''), stderr: '', code: names.length ? 0 : 1 };
}
