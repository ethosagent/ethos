// The relay and writer SCRIPTS (relay.ts) executed by the local POSIX `sh` on a temp dir: no
// container needed, so the hang / orphan / forging-detection guarantees are pinned on every
// machine that has sh, mkfifo and ln (macOS and Linux). The real-container run of the same
// scripts is sandbox-host.docker.test.ts (docker-gated).

import { type ChildProcess, spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AgentEvent, ExecChunk } from '@ethosagent/types';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  assertRelayDir,
  buildCleanupCommand,
  buildInboxWriteArgv,
  buildInboxWriteStdin,
  buildRelayCommand,
  seqName,
} from '../relay';
import { SandboxAcpHost, type SandboxExecPort } from '../sandbox-host';

const posix = process.platform !== 'win32';

interface Ran {
  code: number | null;
  stdout: string;
  stderr: string;
  ms: number;
}

function sh(cmd: string, stdin?: string): { child: ChildProcess; done: Promise<Ran> } {
  const t0 = Date.now();
  const child = spawn('sh', ['-c', cmd], { stdio: ['pipe', 'pipe', 'pipe'] });
  let stdout = '';
  let stderr = '';
  child.stdout?.on('data', (d: Buffer) => {
    stdout += d.toString();
  });
  child.stderr?.on('data', (d: Buffer) => {
    stderr += d.toString();
  });
  child.stdin?.on('error', () => {});
  child.stdin?.end(stdin ?? '');
  const done = new Promise<Ran>((resolve) => {
    child.on('close', (code) => resolve({ code, stdout, stderr, ms: Date.now() - t0 }));
  });
  return { child, done };
}

/** Resolves with the run, or kills the child and rejects when it does not end in `ms` (a hang). */
async function endsWithin(
  p: { child: ChildProcess; done: Promise<Ran> },
  ms: number,
): Promise<Ran> {
  let timer: NodeJS.Timeout | undefined;
  const hang = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      p.child.kill('SIGKILL');
      reject(new Error(`still running after ${ms} ms (hang)`));
    }, ms);
  });
  try {
    return await Promise.race([p.done, hang]);
  } finally {
    clearTimeout(timer);
  }
}

class LocalExecPort implements SandboxExecPort {
  async stdinSupported(): Promise<boolean> {
    return true;
  }
  exec(
    _key: string,
    cmd: string,
    o: { env: Record<string, string>; cwd?: string; stdin?: string; signal?: AbortSignal },
  ): AsyncIterable<ExecChunk> {
    const child = spawn('sh', ['-c', cmd], {
      stdio: ['pipe', 'pipe', 'pipe'],
      env: { ...process.env, ...o.env },
      ...(o.cwd ? { cwd: o.cwd } : {}),
    });
    child.stdin.on('error', () => {});
    child.stdin.end(o.stdin ?? '');
    o.signal?.addEventListener('abort', () => child.kill('SIGKILL'), { once: true });
    return (async function* () {
      const q: ExecChunk[] = [];
      let wake: (() => void) | null = null;
      let done = false;
      child.stdout.on('data', (d: Buffer) => {
        q.push({ stream: 'stdout', data: d.toString() });
        wake?.();
      });
      child.stderr.on('data', (d: Buffer) => {
        q.push({ stream: 'stderr', data: d.toString() });
        wake?.();
      });
      child.on('close', (code, sig) => {
        if (sig === null) q.push({ stream: 'exit', code: code ?? 0 });
        done = true;
        wake?.();
      });
      for (;;) {
        while (q.length) yield q.shift() as ExecChunk;
        if (done) return;
        await new Promise<void>((r) => {
          wake = r;
        });
      }
    })();
  }
}

describe.skipIf(!posix)('relay + writer scripts (local sh)', () => {
  let root: string;
  let dir: string;
  const children: ChildProcess[] = [];
  const spawnRelay = (command: string, args: string[]) => {
    const p = sh(buildRelayCommand(dir, command, args));
    children.push(p.child);
    return p;
  };

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'ethos-relay-test-'));
    dir = join(root, 'relay');
  });
  afterEach(() => {
    for (const c of children.splice(0)) c.kill('SIGKILL');
    // best effort: stop any agent a failed test left behind
    for (const f of ['agent.pid', 'relay.pid']) {
      try {
        process.kill(Number(readFileSync(join(dir, f), 'utf8').trim()), 'SIGKILL');
      } catch {
        // already gone
      }
    }
    rmSync(root, { recursive: true, force: true });
  });

  it('never hangs when the agent dies with a large unread inbox (cat blocked on the FIFO)', async () => {
    const relay = spawnRelay('sh', ['-c', 'sleep 0.4; exit 4']);
    await new Promise((r) => setTimeout(r, 150));
    const big = `${'x'.repeat(400_000)}\n`;
    const w = await endsWithin(sh(buildInboxWriteStdin(dir, 1), big), 10_000);
    expect(w.code).toBe(0);
    const r = await endsWithin(relay, 8_000);
    expect(r.code).toBe(4);
  }, 30_000);

  it('a failed feed ends the relay (71) instead of advancing the seq, and kills the agent', async () => {
    if (process.getuid?.() === 0) return; // root reads mode-000 files; the fault cannot be injected
    // `sleep` itself, not `sh -c 'sleep 30'`: dash does not exec the last command of `-c`, so the
    // killed agent pid would be the shell and the orphaned sleep would hold the relay's stdout open.
    const relay = spawnRelay('sleep', ['30']);
    await new Promise((r) => setTimeout(r, 200));
    const f = join(dir, 'inbox', `${seqName(1)}.json`);
    writeFileSync(f, '{"x":1}\n', { mode: 0 });
    const r = await endsWithin(relay, 8_000);
    expect(r.code).toBe(71);
  }, 30_000);

  it('does not start the agent when the stop tombstone is already there', async () => {
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'stop'), '');
    const r = await endsWithin(spawnRelay('sh', ['-c', `touch ${join(root, 'agent-ran')}`]), 5_000);
    expect(r.code).toBe(0);
    expect(existsSync(join(root, 'agent-ran'))).toBe(false);
    expect(existsSync(join(dir, 'agent.pid'))).toBe(false);
  });

  it('cleanup that runs before the relay ever started leaves a tombstone the relay honours', async () => {
    const c = await endsWithin(sh(buildCleanupCommand(dir)), 5_000);
    expect(c.code).toBe(0);
    expect(existsSync(join(dir, 'stop'))).toBe(true);
    const r = await endsWithin(spawnRelay('sh', ['-c', `touch ${join(root, 'agent-ran')}`]), 5_000);
    expect(r.code).toBe(0);
    expect(existsSync(join(root, 'agent-ran'))).toBe(false);
  });

  it('cleanup removes the dir once the relay had started, and kills the agent', async () => {
    const relay = spawnRelay('sleep', ['30']); // not `sh -c`: see the failed-feed case above
    await new Promise((r) => setTimeout(r, 300));
    expect(existsSync(join(dir, 'agent.pid'))).toBe(true);
    const c = await endsWithin(sh(buildCleanupCommand(dir)), 5_000);
    expect(c.code).toBe(0);
    await endsWithin(relay, 8_000);
    expect(existsSync(dir)).toBe(false);
  }, 30_000);

  it('cleanup skips the pid kills and the sleep when the exit file exists', async () => {
    mkdirSync(dir, { recursive: true });
    const bystander = spawn('sleep', ['30']);
    children.push(bystander);
    writeFileSync(join(dir, 'agent.pid'), String(bystander.pid));
    writeFileSync(join(dir, 'exit'), '0\n');
    const c = await endsWithin(sh(buildCleanupCommand(dir)), 5_000);
    expect(c.code).toBe(0);
    expect(c.ms).toBeLessThan(400);
    expect(() => process.kill(bystander.pid as number, 0)).not.toThrow();
    expect(existsSync(dir)).toBe(false);
  });

  it('cleanup ignores a pid file that is not a bare number', async () => {
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'agent.pid'), '12 34; touch pwned\n');
    writeFileSync(join(dir, 'relay.pid'), '-1\n');
    const c = await endsWithin(sh(buildCleanupCommand(dir)), 5_000);
    expect(c.code).toBe(0);
    expect(existsSync(join(root, 'pwned'))).toBe(false);
    expect(existsSync(join(dir, 'pwned'))).toBe(false);
  });

  it('a command starting with "-" is the program, not an option', async () => {
    const r = await endsWithin(spawnRelay('-x', []), 5_000);
    expect(r.code).not.toBe(0);
    expect(`${r.stdout}${r.stderr}`).toMatch(/not found/i);
  });

  describe('writer', () => {
    const run = (cmd: string, stdin = '{"m":1}\n') => endsWithin(sh(cmd, stdin), 15_000);

    it('writes atomically and the message lands whole', async () => {
      const r = await run(buildInboxWriteStdin(dir, 1));
      expect(r.code).toBe(0);
      expect(readFileSync(join(dir, 'inbox', `${seqName(1)}.json`), 'utf8')).toBe('{"m":1}\n');
      expect(existsSync(join(dir, 'inbox', `.${seqName(1)}.tmp`))).toBe(false);
    });

    it('refuses to overwrite an existing message (forged or replayed seq)', async () => {
      mkdirSync(join(dir, 'inbox'), { recursive: true });
      writeFileSync(join(dir, 'inbox', `${seqName(1)}.json`), 'FORGED\n');
      const r = await run(buildInboxWriteStdin(dir, 1));
      expect(r.code).not.toBe(0);
      expect(readFileSync(join(dir, 'inbox', `${seqName(1)}.json`), 'utf8')).toBe('FORGED\n');
    });

    it('refuses a pre-planted staging file', async () => {
      mkdirSync(join(dir, 'inbox'), { recursive: true });
      writeFileSync(join(dir, 'inbox', `.${seqName(1)}.tmp`), 'PLANTED\n');
      const r = await run(buildInboxWriteStdin(dir, 1));
      expect(r.code).not.toBe(0);
      expect(existsSync(join(dir, 'inbox', `${seqName(1)}.json`))).toBe(false);
    });

    it('refuses when seq n-1 is still unconsumed (after a bounded wait)', async () => {
      mkdirSync(join(dir, 'inbox'), { recursive: true });
      writeFileSync(join(dir, 'inbox', `${seqName(1)}.json`), 'first\n');
      const r = await run(buildInboxWriteStdin(dir, 2));
      expect(r.code).not.toBe(0);
      expect(existsSync(join(dir, 'inbox', `${seqName(2)}.json`))).toBe(false);
    });

    it('does not recreate the inbox once the stop tombstone exists', async () => {
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, 'stop'), '');
      const r = await run(buildInboxWriteStdin(dir, 1));
      expect(r.code).not.toBe(0);
      expect(existsSync(join(dir, 'inbox'))).toBe(false);
    });

    it('the no-stdin path refuses the same way (existing target, stop tombstone)', async () => {
      const pieces = buildInboxWriteArgv(dir, 1, '{"m":2}\n');
      for (const p of pieces) expect((await run(p)).code).toBe(0);
      expect(readFileSync(join(dir, 'inbox', `${seqName(1)}.json`), 'utf8')).toBe('{"m":2}\n');
      const again = buildInboxWriteArgv(dir, 1, '{"m":3}\n');
      let failed = false;
      for (const p of again) if ((await run(p)).code !== 0) failed = true;
      expect(failed).toBe(true);
      expect(readFileSync(join(dir, 'inbox', `${seqName(1)}.json`), 'utf8')).toBe('{"m":2}\n');
      writeFileSync(join(dir, 'stop'), '');
      rmSync(join(dir, 'inbox'), { recursive: true, force: true });
      const late = buildInboxWriteArgv(dir, 1, 'late\n');
      expect((await run(late[0] as string)).code).not.toBe(0);
      expect(existsSync(join(dir, 'inbox'))).toBe(false);
    });

    it('creates files private to the uid (umask 077)', async () => {
      await run(buildInboxWriteStdin(dir, 1));
      const { statSync } = await import('node:fs');
      expect(statSync(join(dir, 'inbox', `${seqName(1)}.json`)).mode & 0o077).toBe(0);
    });
  });

  describe('SandboxAcpHost over the local shell', () => {
    // Replies to initialize/session/new, then stops reading stdin and dies: the 400 KB prompt the
    // relay is still feeding is unread, so `cat` blocks on the full FIFO (the old hang).
    const AGENT_JS = `
let buf='';const out=o=>process.stdout.write(JSON.stringify(o)+'\\n');
process.stdin.on('data',d=>{buf+=d;let i;while((i=buf.indexOf('\\n'))>=0){const l=buf.slice(0,i);buf=buf.slice(i+1);if(!l)continue;const m=JSON.parse(l);
if(m.method==='initialize')out({jsonrpc:'2.0',id:m.id,result:{protocolVersion:1}});
else if(m.method==='session/new'){out({jsonrpc:'2.0',id:m.id,result:{sessionId:'s1'}});process.stdin.pause();setTimeout(()=>process.exit(4),400);}}});
`;
    it('run() returns acp_host_died promptly when the agent dies with a large unread inbox', async () => {
      const events: AgentEvent[] = [];
      const t0 = Date.now();
      const run = (async () => {
        for await (const e of new SandboxAcpHost(new LocalExecPort()).run({
          key: 'k',
          jobId: 'jobhang01',
          prompt: 'p'.repeat(400_000),
          workspace: root,
          command: process.execPath,
          args: ['-e', AGENT_JS],
          env: {},
          signal: new AbortController().signal,
          appendLog: () => {},
          gate: async () => ({ outcome: 'cancelled' }),
          relayDir: dir,
        }))
          events.push(e);
      })();
      let timer: NodeJS.Timeout | undefined;
      const hang = new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('run() hung')), 20_000);
      });
      try {
        await Promise.race([run, hang]);
      } finally {
        clearTimeout(timer);
      }
      expect(events.at(-1)).toMatchObject({ type: 'error', code: 'acp_host_died' });
      expect(Date.now() - t0).toBeLessThan(20_000);
    }, 40_000);
  });
});

describe('assertRelayDir', () => {
  it('accepts an absolute path and rejects relative, dash-led, empty and control characters', () => {
    expect(() => assertRelayDir('/tmp/ethos-acp-x')).not.toThrow();
    for (const bad of ['', 'tmp/x', '-rf', '--help', '/tmp/a\nb', '/tmp/a\0b']) {
      expect(() => assertRelayDir(bad)).toThrow(/relay dir/i);
    }
  });
  it('the builders enforce it', () => {
    expect(() => buildRelayCommand('-x', 'agent', [])).toThrow(/relay dir/i);
    expect(() => buildInboxWriteStdin('rel', 1)).toThrow(/relay dir/i);
    expect(() => buildInboxWriteArgv('rel', 1, 'x')).toThrow(/relay dir/i);
    expect(() => buildCleanupCommand('rel')).toThrow(/relay dir/i);
  });
});
