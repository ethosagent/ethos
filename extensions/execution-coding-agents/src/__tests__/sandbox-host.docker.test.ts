// The relay SCRIPT against a real container: real sh, a real FIFO, real `docker exec` one-shot
// writes, and a real (tiny, node-based) ACP agent. Gated like the other docker tests: needs a
// reachable daemon AND `ETHOS_TEST_DOCKER_IMAGE` (an image with sh, mkfifo, base64 and node, e.g.
// node:24-bookworm). No Docker `SandboxProvider` exists in this repo (sandbox-docker is a CLI
// helper), so `DockerExecPort` below is a test-only SandboxExecPort over `docker exec`.

import { spawn } from 'node:child_process';
import type { AgentEvent, ExecChunk } from '@ethosagent/types';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { probeAcpRelay, SandboxAcpHost, type SandboxExecPort } from '../sandbox-host';

function dockerOk(): Promise<boolean> {
  return new Promise((resolve) => {
    try {
      const c = spawn('docker', ['info'], { stdio: 'ignore' });
      c.on('close', (code) => resolve(code === 0));
      c.on('error', () => resolve(false));
    } catch {
      resolve(false);
    }
  });
}
const dockerAvailable = await dockerOk();
const image = process.env.ETHOS_TEST_DOCKER_IMAGE;

function dockerRun(args: string[]): Promise<{ code: number; out: string }> {
  return new Promise((resolve) => {
    const c = spawn('docker', args, { stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    c.stdout.on('data', (d: Buffer) => {
      out += d.toString();
    });
    c.stderr.on('data', (d: Buffer) => {
      out += d.toString();
    });
    c.on('close', (code) => resolve({ code: code ?? 1, out }));
    c.on('error', () => resolve({ code: 1, out }));
  });
}

class DockerExecPort implements SandboxExecPort {
  constructor(
    private readonly container: string,
    private readonly stdin: boolean,
  ) {}
  async stdinSupported(): Promise<boolean> {
    return this.stdin;
  }
  exec(
    _key: string,
    cmd: string,
    o: { env: Record<string, string>; cwd?: string; stdin?: string; signal?: AbortSignal },
  ): AsyncIterable<ExecChunk> {
    const args = ['exec'];
    if (o.stdin !== undefined) args.push('-i');
    for (const [k, v] of Object.entries(o.env)) args.push('-e', `${k}=${v}`);
    if (o.cwd) args.push('-w', o.cwd);
    args.push(this.container, 'sh', '-c', cmd);
    const child = spawn('docker', args, { stdio: ['pipe', 'pipe', 'pipe'] });
    if (o.stdin !== undefined) child.stdin.end(o.stdin);
    else child.stdin.end();
    o.signal?.addEventListener('abort', () => child.kill('SIGKILL'), { once: true });
    return (async function* () {
      const q: ExecChunk[] = [];
      let wake: (() => void) | null = null;
      let done = false;
      const push = (c: ExecChunk): void => {
        q.push(c);
        wake?.();
      };
      child.stdout.on('data', (d: Buffer) => push({ stream: 'stdout', data: d.toString() }));
      child.stderr.on('data', (d: Buffer) => push({ stream: 'stderr', data: d.toString() }));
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

// A minimal ACP agent: answers the handshake, streams one chunk, asks permission, finishes.
const AGENT_JS = `
const fs=require('fs');fs.writeFileSync('/tmp/agent-alive.pid',String(process.pid));
let buf='';const out=o=>process.stdout.write(JSON.stringify(o)+'\\n');let promptId;
process.stderr.write('agent up\\n');
process.stdin.on('data',d=>{buf+=d;let i;while((i=buf.indexOf('\\n'))>=0){const l=buf.slice(0,i);buf=buf.slice(i+1);if(!l)continue;const m=JSON.parse(l);
if(m.method==='initialize')out({jsonrpc:'2.0',id:m.id,result:{protocolVersion:1}});
else if(m.method==='session/new')out({jsonrpc:'2.0',id:m.id,result:{sessionId:'s1'}});
else if(m.method==='session/prompt'){promptId=m.id;const len=m.params.prompt[0].text.length;
out({jsonrpc:'2.0',method:'session/update',params:{sessionId:'s1',update:{sessionUpdate:'agent_message_chunk',content:{type:'text',text:'got '+len}}}});
if(len===7)return;
out({jsonrpc:'2.0',id:900,method:'session/request_permission',params:{sessionId:'s1',toolCall:{toolCallId:'t',kind:'execute',title:'x',rawInput:{}},options:[{optionId:'a',name:'A',kind:'allow_once'},{optionId:'d',name:'D',kind:'reject_once'}]}});}
else if(m.id===900)out({jsonrpc:'2.0',id:promptId,result:{stopReason:'end_turn'}});}});
process.stdin.on('end',()=>process.exit(0));
`;

describe.skipIf(!dockerAvailable || !image)('SandboxAcpHost relay (real container)', () => {
  const name = `ethos-acp-relay-test-${Math.random().toString(36).slice(2, 8)}`;
  beforeAll(async () => {
    const r = await dockerRun([
      'run',
      '-d',
      '--rm',
      '--name',
      name,
      image as string,
      'sleep',
      '600',
    ]);
    if (r.code !== 0) throw new Error(`docker run failed: ${r.out}`);
  }, 60_000);
  afterAll(async () => {
    await dockerRun(['rm', '-f', name]);
  });

  const base = (over: Record<string, unknown> = {}) => ({
    key: 'goal:g',
    jobId: 'jobdocker1',
    prompt: 'hello',
    workspace: '/tmp',
    command: 'node',
    args: ['-e', AGENT_JS],
    env: {},
    signal: new AbortController().signal,
    appendLog: () => {},
    gate: async () => ({ outcome: 'selected' as const, optionId: 'a' }),
    ...over,
  });

  async function collect(it: AsyncIterable<AgentEvent>): Promise<AgentEvent[]> {
    const out: AgentEvent[] = [];
    for await (const e of it) out.push(e);
    return out;
  }

  it('the box supports the relay', async () => {
    expect(await probeAcpRelay(new DockerExecPort(name, true), 'k')).toEqual([]);
  });

  it('completes a full ACP turn with stdin writes, then removes the relay dir', async () => {
    const events = await collect(new SandboxAcpHost(new DockerExecPort(name, true)).run(base()));
    expect(events.find((e) => e.type === 'text_delta')).toMatchObject({ text: 'got 5' });
    expect(events.at(-1)?.type).toBe('done');
    const ls = await dockerRun([
      'exec',
      name,
      'sh',
      '-c',
      'ls -d /tmp/ethos-acp-* 2>/dev/null | wc -l',
    ]);
    expect(ls.out.trim()).toBe('0');
  }, 60_000);

  it('completes with the no-stdin path and a message larger than one argv chunk', async () => {
    const size = Number(process.env.ETHOS_RELAY_TEST_BYTES ?? 70_000);
    const big = 'y'.repeat(size);
    const events = await collect(
      new SandboxAcpHost(new DockerExecPort(name, false), { forceArgvWrites: true }).run(
        base({ prompt: big }),
      ),
    );
    expect(events.find((e) => e.type === 'text_delta')).toMatchObject({ text: `got ${size}` });
    expect(events.at(-1)?.type).toBe('done');
  }, 240_000);

  it('abort kills the agent inside the box and removes the relay dir', async () => {
    const ac = new AbortController();
    const events = await collect(
      new SandboxAcpHost(new DockerExecPort(name, true)).run(
        base({
          signal: ac.signal,
          gate: async () => {
            ac.abort();
            return { outcome: 'cancelled' as const };
          },
        }),
      ),
    );
    expect(events.at(-1)?.type).not.toBe('done');
    const alive = await dockerRun([
      'exec',
      name,
      'sh',
      '-c',
      'kill -0 $(cat /tmp/agent-alive.pid) 2>/dev/null && echo alive || echo dead',
    ]);
    expect(alive.out.trim()).toBe('dead');
    const ls = await dockerRun([
      'exec',
      name,
      'sh',
      '-c',
      'ls -d /tmp/ethos-acp-* 2>/dev/null | wc -l',
    ]);
    expect(ls.out.trim()).toBe('0');
  }, 60_000);

  it('an agent that exits at once is reported as acp_host_died', async () => {
    const events = await collect(
      new SandboxAcpHost(new DockerExecPort(name, true)).run(
        base({ command: 'sh', args: ['-c', 'echo boom >&2; exit 4'] }),
      ),
    );
    expect(events.at(-1)).toMatchObject({ type: 'error', code: 'acp_host_died' });
    expect((events.at(-1) as { error: string }).error).toContain('boom');
  }, 60_000);
});
