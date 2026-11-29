// A fake sandbox vendor for the example plugin: an in-process HTTP server on 127.0.0.1 whose
// boxes are plain objects (a file map, a process list, an egress plan). It never runs a host
// process and never touches the host filesystem: every "command" is interpreted by the tiny
// shell below (echo, cat, mkdir -p, ps, sleep, printenv, true, false, curl, `&&`, `>`, `&`).
// `curl` makes no request: it answers from the box's egress plan, so the startup probe and the
// contract kit can check that egress is enforced. Hibernate keeps files and drops processes.
// The tests start it; `pnpm vitest run examples/plugins/sandbox-provider` needs no network.

import { randomUUID } from 'node:crypto';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { posix } from 'node:path';

interface Plan {
  mode?: string;
  hosts?: string[];
  deny?: string[];
}

interface Box {
  id: string;
  tags: Record<string, string>;
  state: 'running' | 'hibernated';
  createdAt: number;
  files: Map<string, string>;
  procs: string[];
  egress: Plan;
}

export interface LocalSandboxServer {
  url: string;
  /** Live boxes by id (read-only view for assertions). */
  boxes: ReadonlyMap<string, Box>;
  close(): Promise<void>;
}

const ROOT = '/workspace';

/** `$NAME` / `${NAME}` expansion and quote handling; returns the words of one command. */
function words(src: string, env: Record<string, string>): string[] {
  const out: string[] = [];
  let cur = '';
  let quote: '"' | "'" | null = null;
  let any = false;
  for (let i = 0; i < src.length; i++) {
    const ch = src[i] ?? '';
    if (quote === "'") {
      if (ch === "'") quote = null;
      else cur += ch;
      continue;
    }
    if (ch === '$') {
      const m = /^\$(?:\{([A-Za-z_]\w*)\}|([A-Za-z_]\w*))/.exec(src.slice(i));
      if (m) {
        cur += env[m[1] ?? m[2] ?? ''] ?? '';
        i += m[0].length - 1;
        continue;
      }
    }
    if (quote === '"') {
      if (ch === '"') quote = null;
      else cur += ch;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
      any = true;
    } else if (/\s/.test(ch)) {
      if (cur !== '' || any) out.push(cur);
      cur = '';
      any = false;
    } else cur += ch;
  }
  if (cur !== '' || any) out.push(cur);
  return out;
}

function hostOf(url: string): string {
  try {
    return new URL(url).hostname;
  } catch {
    return url;
  }
}

function egressAllows(plan: Plan, host: string): boolean {
  const match = (p: string) => p === host || (p.startsWith('*.') && host.endsWith(p.slice(1)));
  if ((plan.deny ?? []).some(match)) return false;
  if (plan.mode === 'open') return true;
  if (plan.mode === 'allowHosts') return (plan.hosts ?? []).some(match);
  return false;
}

interface Result {
  stdout: string;
  stderr: string;
  code: number;
}

function runOne(b: Box, line: string, env: Record<string, string>, stdin: string, cwd: string) {
  let cmd = line.trim();
  if (cmd.endsWith('&')) {
    b.procs.push(cmd.slice(0, -1).trim());
    return { stdout: '', stderr: '', code: 0 };
  }
  let target: { path: string; append: boolean } | undefined;
  const redirect = /\s(>>?)\s*(\S+)\s*$/.exec(cmd);
  if (redirect) {
    target = { path: posix.resolve(cwd, redirect[2] ?? ''), append: redirect[1] === '>>' };
    cmd = cmd.slice(0, redirect.index);
  }
  const [name = '', ...args] = words(cmd, env);
  const ok = (stdout = ''): Result => ({ stdout, stderr: '', code: 0 });
  const fail = (stderr: string, code = 1): Result => ({ stdout: '', stderr, code });
  let r: Result;
  switch (name) {
    case 'echo':
      r = ok(`${args.join(' ')}\n`);
      break;
    case 'true':
    case 'mkdir':
    case 'sleep':
      r = ok();
      break;
    case 'false':
      r = fail('');
      break;
    case 'printenv':
      r = env[args[0] ?? ''] === undefined ? fail('') : ok(`${env[args[0] ?? '']}\n`);
      break;
    case 'cat': {
      if (args.length === 0) {
        r = ok(stdin);
        break;
      }
      const text = b.files.get(posix.resolve(cwd, args[0] ?? ''));
      r = text === undefined ? fail(`cat: ${args[0]}: No such file or directory\n`) : ok(text);
      break;
    }
    case 'ps':
      r = ok(`PID CMD\n${b.procs.map((p, i) => `${i + 100} ${p}\n`).join('')}`);
      break;
    case 'curl': {
      const url = args.find((a) => /^https?:\/\//.test(a)) ?? '';
      r = egressAllows(b.egress, hostOf(url))
        ? ok()
        : fail(`curl: (7) Failed to connect to ${hostOf(url)}: blocked by egress plan\n`, 7);
      break;
    }
    default:
      r = fail(`${name}: command not found\n`, 127);
  }
  if (target && r.code === 0) {
    const before = target.append ? (b.files.get(target.path) ?? '') : '';
    b.files.set(target.path, before + r.stdout);
    r = { ...r, stdout: '' };
  }
  return r;
}

function run(b: Box, cmd: string, env: Record<string, string>, stdin: string, cwd: string) {
  let out: Result = { stdout: '', stderr: '', code: 0 };
  for (const part of cmd.split('&&')) {
    const r = runOne(b, part, env, stdin, cwd);
    out = { stdout: out.stdout + r.stdout, stderr: out.stderr + r.stderr, code: r.code };
    if (r.code !== 0) break;
  }
  return out;
}

async function body(req: IncomingMessage): Promise<Record<string, unknown>> {
  let raw = '';
  for await (const chunk of req) raw += String(chunk);
  if (raw === '') return {};
  const parsed: unknown = JSON.parse(raw);
  return typeof parsed === 'object' && parsed !== null ? { ...parsed } : {};
}

const list = (v: unknown): string[] =>
  Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : [];
const plan = (v: unknown): Plan => {
  if (typeof v !== 'object' || v === null) return {};
  const o = v as { mode?: unknown; hosts?: unknown; deny?: unknown };
  return {
    ...(typeof o.mode === 'string' ? { mode: o.mode } : {}),
    hosts: list(o.hosts),
    deny: list(o.deny),
  };
};

const strings = (v: unknown): Record<string, string> => {
  const out: Record<string, string> = {};
  if (typeof v === 'object' && v !== null) {
    for (const [k, x] of Object.entries(v)) if (typeof x === 'string') out[k] = x;
  }
  return out;
};

/** Start the fake on an ephemeral port. `token`, when set, must arrive as `Bearer <token>`. */
export async function startLocalSandboxServer(
  opts: { token?: string } = {},
): Promise<LocalSandboxServer> {
  const boxes = new Map<string, Box>();
  const send = (res: ServerResponse, status: number, value?: unknown) => {
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(value === undefined ? undefined : JSON.stringify(value));
  };
  const server = createServer((req, res) => {
    void (async () => {
      if (opts.token && req.headers.authorization !== `Bearer ${opts.token}`) {
        return send(res, 401, { error: 'unauthorized' });
      }
      const url = req.url ?? '/';
      const b = await body(req);
      if (url === '/health') return send(res, 200, { ok: true });
      if (url === '/boxes' && req.method === 'POST') {
        const box: Box = {
          id: `box-${randomUUID().slice(0, 8)}`,
          tags: strings(b.tags),
          state: 'running',
          createdAt: Date.now(),
          files: new Map(),
          procs: [],
          egress: plan(b.egress),
        };
        boxes.set(box.id, box);
        return send(res, 200, { id: box.id });
      }
      if (url === '/boxes/list') {
        const want = Object.entries(strings(b.tags));
        const found = [...boxes.values()].filter((x) => want.every(([k, v]) => x.tags[k] === v));
        return send(
          res,
          200,
          found.map((x) => ({ id: x.id, tags: x.tags, state: x.state, createdAt: x.createdAt })),
        );
      }
      const m = /^\/boxes\/([^/]+)(?:\/(\w+))?$/.exec(url);
      const box = m ? boxes.get(decodeURIComponent(m[1] ?? '')) : undefined;
      if (!m || !box) return send(res, 404, { error: 'no such box' });
      const op = m[2];
      if (!op && req.method === 'DELETE') {
        boxes.delete(box.id);
        return send(res, 204);
      }
      if (!op) return send(res, 200, { state: box.state });
      if (op === 'hibernate') {
        box.state = 'hibernated';
        box.procs = [];
        return send(res, 200, { performed: 'filesystem' });
      }
      if (op === 'restore') {
        box.state = 'running';
        if (b.egress) box.egress = plan(b.egress);
        return send(res, 200, {});
      }
      if (box.state !== 'running') return send(res, 409, { error: 'hibernated' });
      const path = posix.resolve(ROOT, typeof b.path === 'string' ? b.path : '');
      if (op === 'read') {
        const text = box.files.get(path);
        if (text === undefined) return send(res, 404, { error: 'no such file' });
        return send(res, 200, { base64: Buffer.from(text).toString('base64') });
      }
      if (op === 'write') {
        box.files.set(path, Buffer.from(String(b.base64 ?? ''), 'base64').toString());
        return send(res, 200, {});
      }
      if (op === 'exec') {
        const cwd = typeof b.cwd === 'string' ? b.cwd : ROOT;
        const stdin = typeof b.stdin === 'string' ? b.stdin : '';
        return send(res, 200, run(box, String(b.cmd ?? ''), strings(b.env), stdin, cwd));
      }
      return send(res, 404, { error: 'no such operation' });
    })().catch((err: unknown) => send(res, 500, { error: String(err) }));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  const port = typeof address === 'object' && address ? address.port : 0;
  return {
    url: `http://127.0.0.1:${port}`,
    boxes,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.closeAllConnections();
        server.close((err) => (err ? reject(err) : resolve()));
      }),
  };
}
