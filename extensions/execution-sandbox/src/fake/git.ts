// Simulated git for the fake provider (plan 08 S5, S7): clone, fetch,
// checkout, config --get-regexp, remote get-url, ls-remote, rev-parse.
// It writes `.git/config` exactly as git would, including any userinfo in the
// clone URL, so the contract kit's `seed-no-credential-persists` case can
// catch a seeder that puts the token in the URL. `-c` settings apply to one
// invocation and are never written to `.git/config`, as with real git.
// Nothing here touches the network or the host.

import { posix } from 'node:path';
import { FakeFs } from './fs';
import { configNames, type GitReadCtx, runGitRead } from './git-read';

export interface FakeGitRemote {
  /** Branch → commit. */
  branches: Record<string, string>;
  /** Files at the branches' commits (all branches share them unless `commits` says otherwise). */
  files?: Record<string, string>;
  /** Commit → files, filled in as commits are added. */
  commits?: Record<string, Record<string, string>>;
  /** When set, a clone or fetch must present this token. */
  token?: string;
}

export interface GitWorld {
  remotes: Map<string, FakeGitRemote>;
}

interface GitCtx {
  fs: FakeFs;
  env: Record<string, string>;
  cwd: string;
  git: GitWorld;
  /** Run a command in the box (a config-triggered program; ./git-read.ts). */
  run?: (cmd: string) => void;
}

interface Result {
  stdout: string;
  stderr: string;
  code: number;
}

const SHA_RE = /^[0-9a-f]{40}$/;

/** The URL without userinfo, and the password it carried, if any. */
export function splitUserinfo(url: string): { bare: string; password: string | null } {
  const m = /^(https?:\/\/)([^/@]*)@(.*)$/.exec(url);
  if (!m) return { bare: url, password: null };
  const info = m[2] ?? '';
  const colon = info.indexOf(':');
  return { bare: `${m[1]}${m[3]}`, password: colon >= 0 ? info.slice(colon + 1) : info };
}

export function filesAt(remote: FakeGitRemote, sha: string): Record<string, string> {
  return remote.commits?.[sha] ?? remote.files ?? {};
}

const fatal = (msg: string, code = 128): Result => ({
  stdout: '',
  stderr: `fatal: ${msg}\n`,
  code,
});

function authorised(
  remote: FakeGitRemote,
  url: string,
  helpers: string[],
  env: Record<string, string>,
): boolean {
  if (!remote.token) return true;
  if (splitUserinfo(url).password === remote.token) return true;
  // A non-empty helper after the last reset answers from this exec's env.
  const active = helpers.slice(helpers.lastIndexOf('') + 1);
  return active.length > 0 && env.ETHOS_GIT_TOKEN === remote.token;
}

function resolveRef(remote: FakeGitRemote, ref: string | undefined): string | null {
  if (ref && SHA_RE.test(ref)) return ref;
  if (ref) return remote.branches[ref] ?? null;
  return remote.branches.main ?? Object.values(remote.branches)[0] ?? null;
}

function writeTree(fs: FakeFs, dir: string, files: Record<string, string>): void {
  for (const [rel, text] of Object.entries(files)) {
    const abs = posix.join(dir, rel);
    fs.mkdirp(posix.dirname(abs));
    fs.write(abs, text);
  }
}

/** `section[.sub].key value` pairs, as `git config --list` names them. */
function configEntries(text: string): Array<[string, string]> {
  const out: Array<[string, string]> = [];
  let section = '';
  for (const raw of text.split('\n')) {
    const line = raw.trim();
    const sec = /^\[([^\s\]"]+)(?:\s+"([^"]*)")?\]$/.exec(line);
    if (sec) {
      section = sec[2] !== undefined ? `${sec[1]}.${sec[2]}` : (sec[1] ?? '');
      continue;
    }
    const kv = /^([A-Za-z0-9-]+)\s*=\s*(.*)$/.exec(line);
    if (kv && section)
      out.push([`${section.toLowerCase()}.${(kv[1] ?? '').toLowerCase()}`, kv[2] ?? '']);
  }
  return out;
}

function originUrl(fs: FakeFs, repo: string): string | null {
  const cfg = fs.readText(posix.join(repo, '.git/config'));
  if (cfg === null) return null;
  return configEntries(cfg).find(([k]) => k === 'remote.origin.url')?.[1] ?? null;
}

function clone(args: string[], ctx: GitCtx, helpers: string[]): Result {
  let depth: string | undefined;
  let branch: string | undefined;
  const pos: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i] ?? '';
    if (a === '--depth') depth = args[++i];
    else if (a === '--branch' || a === '-b') branch = args[++i];
    else if (a === '--') {
      pos.push(...args.slice(i + 1));
      break;
    } else pos.push(a);
  }
  const [url, dirArg] = pos;
  if (!url) return fatal('You must specify a repository to clone.');
  const { bare } = splitUserinfo(url);
  const remote = ctx.git.remotes.get(bare);
  if (!remote) return fatal(`repository '${bare}' not found`);
  if (!authorised(remote, url, helpers, ctx.env))
    return fatal(`Authentication failed for '${bare}'`);
  const sha = resolveRef(remote, branch);
  if (!sha) return fatal(`Remote branch ${branch} not found in upstream origin`);
  const dir = FakeFs.resolve(dirArg ?? posix.basename(bare, '.git'), ctx.cwd);
  if ((ctx.fs.list(dir)?.length ?? 0) > 0) {
    return fatal(`destination path '${dirArg}' already exists and is not an empty directory.`);
  }
  ctx.fs.mkdirp(posix.join(dir, '.git'));
  const tracked = branch && !SHA_RE.test(branch) ? branch : 'main';
  ctx.fs.write(
    posix.join(dir, '.git/config'),
    [
      '[core]',
      '\trepositoryformatversion = 0',
      '[remote "origin"]',
      `\turl = ${url}`,
      '\tfetch = +refs/heads/*:refs/remotes/origin/*',
      `[branch "${tracked}"]`,
      '\tremote = origin',
      '',
    ].join('\n'),
  );
  ctx.fs.write(posix.join(dir, '.git/HEAD'), `${sha}\n`);
  if (depth) ctx.fs.write(posix.join(dir, '.git/shallow'), `${sha}\n`);
  writeTree(ctx.fs, dir, filesAt(remote, sha));
  return { stdout: '', stderr: `Cloning into '${dirArg ?? dir}'...\n`, code: 0 };
}

/** HEAD's commit and files, when the repo was cloned from a fake remote. */
function headOf(ctx: GitCtx, repo: string): GitReadCtx['head'] {
  const sha = (ctx.fs.readText(posix.join(repo, '.git/HEAD')) ?? '').trim();
  const url = originUrl(ctx.fs, repo);
  const remote = url ? ctx.git.remotes.get(splitUserinfo(url).bare) : undefined;
  return remote && SHA_RE.test(sha) ? { sha, files: filesAt(remote, sha) } : null;
}

export function runGit(argv: string[], ctx: GitCtx): Result {
  let repo = ctx.cwd;
  const helpers: string[] = [];
  const overrides: Array<[string, string]> = [];
  let noPager = false;
  let i = 0;
  for (; i < argv.length; i++) {
    const a = argv[i] ?? '';
    if (a === '-C') repo = FakeFs.resolve(argv[++i] ?? '.', ctx.cwd);
    else if (a === '--no-pager') noPager = true;
    else if (a === '-c') {
      const kv = argv[++i] ?? '';
      if (kv.startsWith('credential.helper=')) helpers.push(kv.slice('credential.helper='.length));
      const eq = kv.indexOf('=');
      overrides.push(
        eq < 0 ? [kv.toLowerCase(), 'true'] : [kv.slice(0, eq).toLowerCase(), kv.slice(eq + 1)],
      );
    } else break;
  }
  if (ctx.env.GIT_WORK_TREE) repo = FakeFs.resolve(ctx.env.GIT_WORK_TREE, ctx.cwd);
  const [sub, ...args] = argv.slice(i);
  const local = { ...ctx, cwd: repo };
  const read: GitReadCtx = {
    fs: ctx.fs,
    env: ctx.env,
    repo,
    overrides,
    head: headOf(ctx, repo),
    run: (cmd) => ctx.run?.(cmd),
  };
  const r = runGitRead(sub ?? '', args, read, noPager);
  if (r) return r;
  if (sub === 'config' && args[0] === '--name-only' && args[1] === '--get-regexp') {
    return configNames(args[2] ?? '', read);
  }
  switch (sub) {
    case 'clone':
      return clone(args, local, helpers);
    case 'fetch': {
      const pos = args.filter((a, j) => !a.startsWith('--') && args[j - 1] !== '--depth');
      const ref = pos[1];
      const url = originUrl(ctx.fs, repo);
      if (!url) return fatal('not a git repository');
      const remote = ctx.git.remotes.get(splitUserinfo(url).bare);
      if (!remote) return fatal(`repository '${url}' not found`);
      if (!authorised(remote, url, helpers, ctx.env)) {
        return fatal(`Authentication failed for '${splitUserinfo(url).bare}'`);
      }
      const sha = resolveRef(remote, ref);
      if (!sha) return fatal(`couldn't find remote ref ${ref}`);
      ctx.fs.write(posix.join(repo, '.git/FETCH_HEAD'), `${sha}\n`);
      return { stdout: '', stderr: '', code: 0 };
    }
    case 'checkout': {
      const target = args.filter((a) => a !== '--detach')[0] ?? '';
      const sha =
        target === 'FETCH_HEAD'
          ? (ctx.fs.readText(posix.join(repo, '.git/FETCH_HEAD')) ?? '').trim()
          : target;
      const url = originUrl(ctx.fs, repo);
      const remote = url ? ctx.git.remotes.get(splitUserinfo(url).bare) : undefined;
      if (!remote || !SHA_RE.test(sha)) return fatal(`reference is not a tree: ${target}`);
      writeTree(ctx.fs, repo, filesAt(remote, sha));
      ctx.fs.write(posix.join(repo, '.git/HEAD'), `${sha}\n`);
      return { stdout: '', stderr: `HEAD is now at ${sha.slice(0, 7)}\n`, code: 0 };
    }
    case 'config': {
      if (args[0] !== '--get-regexp') return fatal('only --get-regexp is simulated');
      const text = ctx.fs.readText(posix.join(repo, '.git/config'));
      if (text === null) return fatal('not in a git directory');
      const re = new RegExp(args[1] ?? '');
      const hits = configEntries(text).filter(([k]) => re.test(k));
      return {
        stdout: hits.map(([k, v]) => `${k} ${v}\n`).join(''),
        stderr: '',
        code: hits.length ? 0 : 1,
      };
    }
    case 'remote': {
      if (args[0] !== 'get-url') return fatal('only remote get-url is simulated');
      const url = originUrl(ctx.fs, repo);
      return url
        ? { stdout: `${url}\n`, stderr: '', code: 0 }
        : fatal("No such remote 'origin'", 2);
    }
    case 'ls-remote': {
      const [url, ref] = args.filter((a) => !a.startsWith('-'));
      const remote = url ? ctx.git.remotes.get(splitUserinfo(url).bare) : undefined;
      if (!remote) return fatal(`repository '${url}' not found`);
      const lines = Object.entries(remote.branches)
        .filter(([b]) => !ref || b === ref || `refs/heads/${b}` === ref)
        .map(([b, sha]) => `${sha}\trefs/heads/${b}\n`);
      return { stdout: lines.join(''), stderr: '', code: 0 };
    }
    case 'rev-parse': {
      const head = ctx.fs.readText(posix.join(repo, '.git/HEAD'));
      return head ? { stdout: head, stderr: '', code: 0 } : fatal('not a git repository');
    }
    default:
      return fatal(`'${sub ?? ''}' is not a simulated git command`, 1);
  }
}
