// A tiny, deterministic shell for the fake provider (plan 08 S5). It models
// exactly the commands the lifecycle and seed tests need and spawns nothing:
// every command reads and writes the box's `FakeFs`. Unknown commands exit
// 127, as a shell would.
//
// Supported: echo, printf, cat, ls, rm, mkdir -p, pwd, env, printenv,
// grep -rlF, sleep, ps, kill, tail -n N, realpath, true, false, exit N, `NAME=value cmd`,
// `>`/`>>`, `&&`, `||`, `;`, newlines, `\`-newline continuation, a
// trailing `&` (the command is recorded as a running process, not run), and a
// simulated `git` (./git). Quoting: single quotes are literal; double quotes
// and bare words expand `$NAME` / `${NAME}` from this exec's env only.

import { FakeFs } from './fs';
import { type GitWorld, runGit } from './git';
import { type FakeNet, runCurl } from './net';

export interface FakeProcess {
  pid: number;
  cmd: string;
}

export interface ShellContext {
  fs: FakeFs;
  env: Record<string, string>;
  cwd: string;
  stdin?: string;
  procs: FakeProcess[];
  nextPid: () => number;
  git: GitWorld;
  /** The box's network; without it `curl` is not installed (exit 127). */
  net?: FakeNet;
}

export interface ShellResult {
  stdout: string;
  stderr: string;
  code: number;
}

type Token = { t: 'word'; v: string; quoted: boolean } | { t: 'op'; v: string };

const OPS = ['&&', '||', '>>', ';', '&', '>'];

export function tokenize(input: string, env: Record<string, string>): Token[] {
  const src = input.replace(/\\\n/g, '');
  const out: Token[] = [];
  let word = '';
  let quoted = false;
  let inWord = false;
  const lookup = (name: string) => env[name] ?? '';
  const flush = () => {
    if (inWord && (word !== '' || quoted)) out.push({ t: 'word', v: word, quoted });
    word = '';
    quoted = false;
    inWord = false;
  };
  const expand = (i: number): [string, number] => {
    // `src[i]` is `$`; returns the value and the index after the name.
    if (src[i + 1] === '{') {
      const end = src.indexOf('}', i + 2);
      if (end > 0) return [lookup(src.slice(i + 2, end)), end + 1];
    }
    const m = /^[A-Za-z_][A-Za-z0-9_]*|^[0-9]/.exec(src.slice(i + 1));
    if (!m) return ['$', i + 1];
    return [lookup(m[0]), i + 1 + m[0].length];
  };
  let i = 0;
  while (i < src.length) {
    const c = src[i] ?? '';
    if (c === "'") {
      const end = src.indexOf("'", i + 1);
      const stop = end < 0 ? src.length : end;
      word += src.slice(i + 1, stop);
      quoted = inWord = true;
      i = stop + 1;
    } else if (c === '"') {
      quoted = inWord = true;
      i++;
      while (i < src.length && src[i] !== '"') {
        if (src[i] === '\\' && ['"', '\\', '$'].includes(src[i + 1] ?? '')) {
          word += src[i + 1];
          i += 2;
        } else if (src[i] === '$') {
          const [v, next] = expand(i);
          word += v;
          i = next;
        } else {
          word += src[i];
          i++;
        }
      }
      i++;
    } else if (c === '\\') {
      word += src[i + 1] ?? '';
      inWord = true;
      i += 2;
    } else if (c === '$') {
      const [v, next] = expand(i);
      word += v;
      inWord = true;
      i = next;
    } else if (c === ' ' || c === '\t') {
      flush();
      i++;
    } else if (c === '\n') {
      flush();
      out.push({ t: 'op', v: ';' });
      i++;
    } else {
      const op = OPS.find((o) => src.startsWith(o, i));
      if (op) {
        flush();
        out.push({ t: 'op', v: op });
        i += op.length;
      } else {
        word += c;
        inWord = true;
        i++;
      }
    }
  }
  flush();
  return out;
}

interface Simple {
  words: string[];
  redirect?: { append: boolean; path: string };
  background: boolean;
  /** How this command joins the previous one. */
  join: ';' | '&&' | '||';
}

function parse(tokens: Token[]): Simple[] {
  const cmds: Simple[] = [];
  let cur: Simple = { words: [], background: false, join: ';' };
  const push = (nextJoin: Simple['join']) => {
    if (cur.words.length > 0 || cur.redirect) cmds.push(cur);
    cur = { words: [], background: false, join: nextJoin };
  };
  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i];
    if (!tok) continue;
    if (tok.t === 'word') {
      cur.words.push(tok.v);
    } else if (tok.v === '>' || tok.v === '>>') {
      const target = tokens[i + 1];
      if (target?.t === 'word') cur.redirect = { append: tok.v === '>>', path: target.v };
      i++;
    } else if (tok.v === '&') {
      cur.background = true;
      push(';');
    } else {
      push(tok.v === '&&' ? '&&' : tok.v === '||' ? '||' : ';');
    }
  }
  push(';');
  return cmds;
}

class ExitSignal {
  constructor(readonly code: number) {}
}

const ok = (stdout = ''): ShellResult => ({ stdout, stderr: '', code: 0 });
const fail = (stderr: string, code = 1): ShellResult => ({ stdout: '', stderr, code });

function printf(args: string[]): string {
  const [fmt = '', ...rest] = args;
  const unescapeFmt = (s: string) =>
    s.replace(/\\(n|t|\\)/g, (_m, c: string) => (c === 'n' ? '\n' : c === 't' ? '\t' : '\\'));
  let out = '';
  let idx = 0;
  do {
    out += unescapeFmt(fmt).replace(/%([s%])/g, (_m, c: string) =>
      c === '%' ? '%' : (rest[idx++] ?? ''),
    );
  } while (idx < rest.length && fmt.includes('%s'));
  return out;
}

function flags(args: string[]): { flags: Set<string>; rest: string[] } {
  const set = new Set<string>();
  const rest: string[] = [];
  for (const a of args) {
    if (a.startsWith('-') && a.length > 1 && rest.length === 0) {
      for (const f of a.slice(1)) set.add(f);
    } else rest.push(a);
  }
  return { flags: set, rest };
}

function grep(args: string[], ctx: ShellContext): ShellResult {
  let pattern: string | undefined;
  const paths: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i] ?? '';
    if (a === '-e') pattern = args[++i] ?? '';
    else if (a.startsWith('-')) continue;
    else if (pattern === undefined) pattern = a;
    else paths.push(a);
  }
  if (pattern === undefined) return fail('grep: no pattern\n', 2);
  const hits: string[] = [];
  for (const p of paths.length ? paths : ['.']) {
    for (const file of ctx.fs.walk(FakeFs.resolve(p, ctx.cwd))) {
      if ((ctx.fs.readText(file) ?? '').includes(pattern)) hits.push(file);
    }
  }
  return hits.length ? ok(hits.map((h) => `${h}\n`).join('')) : { stdout: '', stderr: '', code: 1 };
}

function builtin(words: string[], ctx: ShellContext, env: Record<string, string>): ShellResult {
  const [cmd = '', ...args] = words;
  const at = (p: string) => FakeFs.resolve(p, ctx.cwd);
  switch (cmd) {
    case 'echo':
      return ok(`${args.join(' ')}\n`);
    case 'printf':
      return ok(printf(args));
    case 'true':
      return ok();
    case 'false':
      return { stdout: '', stderr: '', code: 1 };
    case 'pwd':
      return ok(`${ctx.cwd}\n`);
    case 'sleep':
      return ok();
    case 'exit':
      throw new ExitSignal(Number(args[0] ?? 0) || 0);
    case 'env':
      return ok(
        Object.entries(env)
          .map(([k, v]) => `${k}=${v}\n`)
          .join(''),
      );
    case 'printenv': {
      if (args.length === 0) return builtin(['env'], ctx, env);
      const v = env[args[0] ?? ''];
      return v === undefined ? { stdout: '', stderr: '', code: 1 } : ok(`${v}\n`);
    }
    case 'cat': {
      if (args.length === 0) return ok(ctx.stdin ?? '');
      let out = '';
      for (const a of args) {
        const text = ctx.fs.readText(at(a));
        if (text === null)
          return { stdout: out, stderr: `cat: ${a}: No such file or directory\n`, code: 1 };
        out += text;
      }
      return ok(out);
    }
    case 'ls': {
      const { rest } = flags(args);
      const dir = at(rest[0] ?? '.');
      if (ctx.fs.isFile(dir)) return ok(`${rest[0]}\n`);
      const names = ctx.fs.list(dir);
      if (!names) return fail(`ls: ${rest[0]}: No such file or directory\n`, 2);
      return ok(names.map((n) => `${n}\n`).join(''));
    }
    case 'mkdir': {
      const { flags: f, rest } = flags(args);
      for (const d of rest) {
        const abs = at(d);
        if (!f.has('p') && ctx.fs.isDir(abs)) return fail(`mkdir: ${d}: File exists\n`);
        ctx.fs.mkdirp(abs);
      }
      return ok();
    }
    case 'rm': {
      const { flags: f, rest } = flags(args);
      for (const p of rest) {
        if (!ctx.fs.remove(at(p), f.has('r')) && !f.has('f')) {
          return fail(`rm: ${p}: No such file or directory\n`);
        }
      }
      return ok();
    }
    case 'grep':
      return grep(args, ctx);
    case 'ps':
      return ok(`PID CMD\n${ctx.procs.map((p) => `${p.pid} ${p.cmd}\n`).join('')}`);
    case 'kill': {
      const pid = Number(args.filter((a) => !a.startsWith('-'))[0]);
      const idx = ctx.procs.findIndex((p) => p.pid === pid);
      if (idx < 0) return fail(`kill: (${pid}) - No such process\n`);
      ctx.procs.splice(idx, 1);
      return ok();
    }
    case 'git':
      return runGit(args, {
        ...ctx,
        env,
        // A program the repo's config names runs as a command in this box.
        run: (cmd) => void runShell(cmd, { ...ctx, env: { ...ctx.env } }),
      });
    case 'tail': {
      const n = args[0] === '-n' ? Number(args[1]) : 10;
      const file = args[args.indexOf('--') + 1] ?? args[args.length - 1] ?? '';
      const text = ctx.fs.readText(at(file));
      if (text === null) return fail(`tail: ${file}: No such file or directory\n`);
      const lines = text.replace(/\n$/, '').split('\n');
      return ok(`${lines.slice(Math.max(0, lines.length - n)).join('\n')}\n`);
    }
    case 'realpath': {
      const p = args[args.length - 1] ?? '';
      const abs = at(p);
      if (!ctx.fs.isFile(abs) && !ctx.fs.isDir(abs)) {
        return fail(`realpath: ${p}: No such file or directory\n`);
      }
      return ok(`${abs}\n`);
    }
    default:
      if (cmd === 'curl' && ctx.net) return runCurl(args, ctx.net);
      return fail(`${cmd}: command not found\n`, 127);
  }
}

const ASSIGN_RE = /^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/s;

/** Run one command line in a box. Never throws for a command failure: it exits non-zero. */
export function runShell(line: string, ctx: ShellContext): ShellResult {
  const cmds = parse(tokenize(line, ctx.env));
  let stdout = '';
  let stderr = '';
  let code = 0;
  try {
    for (const c of cmds) {
      if (c.join === '&&' && code !== 0) continue;
      if (c.join === '||' && code === 0) continue;
      const env = { ...ctx.env };
      const words = [...c.words];
      while (words.length > 1 && ASSIGN_RE.test(words[0] ?? '')) {
        const m = ASSIGN_RE.exec(words.shift() ?? '');
        if (m?.[1]) env[m[1]] = m[2] ?? '';
      }
      if (c.background) {
        ctx.procs.push({ pid: ctx.nextPid(), cmd: words.join(' ') });
        code = 0;
        continue;
      }
      const r = words.length ? builtin(words, ctx, env) : ok();
      if (c.redirect) {
        const target = FakeFs.resolve(c.redirect.path, ctx.cwd);
        const wrote = c.redirect.append
          ? ctx.fs.append(target, r.stdout)
          : ctx.fs.write(target, r.stdout);
        stderr += r.stderr;
        if (!wrote) {
          stderr += `sh: ${c.redirect.path}: No such file or directory\n`;
          code = 1;
          continue;
        }
      } else {
        stdout += r.stdout;
        stderr += r.stderr;
      }
      code = r.code;
    }
  } catch (err) {
    if (err instanceof ExitSignal) return { stdout, stderr, code: err.code };
    throw err;
  }
  return { stdout, stderr, code };
}
