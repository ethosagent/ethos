// SandboxAcpHost over a FAKE exec port: framing, ordering of host->agent writes, the permission
// round trip, the no-stdin (chunked argv) path, failure modes and abort cleanup. The relay SCRIPT
// itself is proven against a real container in sandbox-host.docker.test.ts (docker-gated).

import type { AgentEvent, ExecChunk } from '@ethosagent/types';
import { describe, expect, it } from 'vitest';
import {
  buildInboxWriteArgv,
  buildRelayCommand,
  parseProbeOutput,
  seqName,
  shQuote,
} from '../relay';
import {
  probeAcpRelay,
  SandboxAcpHost,
  type SandboxAcpHostSpec,
  type SandboxExecPort,
} from '../sandbox-host';

// biome-ignore lint/suspicious/noExplicitAny: hand-rolled JSON-RPC double.
type Json = any;

class FakeBox implements SandboxExecPort {
  readonly delivered: Array<{ name: string; msg: Json }> = [];
  readonly execs: Array<{
    cmd: string;
    stdin?: string;
    env: Record<string, string>;
    teardown?: boolean;
  }> = [];
  cleaned = false;
  relayEnd: ((code: number) => void) | null = null;
  private emit: ((c: ExecChunk) => void) | null = null;
  private staged = new Map<string, string>();
  private permissionReplyHandler: ((r: Json) => void) | null = null;
  permissionAnswer: Json = null;
  failWrites = false;
  stdin = true;
  silentAgent = false;
  hangWrites = false;
  noExitOnWrites = false;
  stdinError: Error | null = null;
  longSignal: AbortSignal | undefined;

  async stdinSupported(): Promise<boolean> {
    if (this.stdinError) throw this.stdinError;
    return this.stdin;
  }

  exec(
    _key: string,
    cmd: string,
    o: { env: Record<string, string>; stdin?: string; signal?: AbortSignal; teardown?: boolean },
  ): AsyncIterable<ExecChunk> {
    this.execs.push({
      cmd,
      env: o.env,
      ...(o.stdin !== undefined ? { stdin: o.stdin } : {}),
      ...(o.teardown ? { teardown: true } : {}),
    });
    const self = this;
    if (cmd.includes('ethos-acp-relay')) {
      self.longSignal = o.signal;
      return (async function* () {
        const q: ExecChunk[] = [];
        let wake: (() => void) | null = null;
        let done = false;
        self.emit = (c) => {
          q.push(c);
          wake?.();
        };
        self.relayEnd = (code) => {
          q.push({ stream: 'exit', code });
          done = true;
          wake?.();
        };
        o.signal?.addEventListener('abort', () => {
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
    return (async function* () {
      if (cmd.includes('touch "$1/stop"')) {
        self.cleaned = true;
      } else if (cmd.includes('command -v')) {
        yield { stream: 'stdout', data: 'base64\n' };
      } else if (cmd.includes('inbox')) {
        if (self.hangWrites) await new Promise<void>(() => {}); // ignores the signal on purpose
        if (self.noExitOnWrites) return; // a stream that ends without an exit chunk
        if (self.failWrites) {
          yield { stream: 'exit', code: 1 };
          return;
        }
        const m = /w '[^']*' (\d{10})(?: '([^']*)')?$/.exec(cmd);
        const name = m?.[1] ?? '?';
        if (o.stdin !== undefined) self.deliver(name, o.stdin);
        else {
          const piece = m?.[2] ?? '';
          self.staged.set(name, (self.staged.get(name) ?? '') + piece);
          if (cmd.includes('base64 -d')) {
            self.deliver(name, Buffer.from(self.staged.get(name) ?? '', 'base64').toString('utf8'));
          }
        }
      }
      yield { stream: 'exit', code: 0 };
    })();
  }

  private send(obj: Json): void {
    this.emit?.({ stream: 'stdout', data: `${JSON.stringify(obj)}\n` });
  }

  private deliver(name: string, line: string): void {
    const msg = JSON.parse(line) as Json;
    this.delivered.push({ name, msg });
    if (this.silentAgent) return;
    if (msg.method === 'initialize')
      this.send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1 } });
    else if (msg.method === 'session/new')
      this.send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 's1' } });
    else if (msg.method === 'session/prompt') {
      this.send({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId: 's1',
          update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'hi' } },
        },
      });
      this.permissionReplyHandler = (r) => {
        this.permissionAnswer = r;
        this.send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
      };
      this.send({
        jsonrpc: '2.0',
        id: 900,
        method: 'session/request_permission',
        params: {
          sessionId: 's1',
          toolCall: {
            toolCallId: 'tc1',
            kind: 'execute',
            title: 'run',
            rawInput: { cmd: 'git push' },
          },
          options: [
            { optionId: 'allow', name: 'Allow', kind: 'allow_once' },
            { optionId: 'deny', name: 'Deny', kind: 'reject_once' },
          ],
        },
      });
    } else if (msg.id === 900) this.permissionReplyHandler?.(msg);
  }
}

function spec(over: Partial<SandboxAcpHostSpec> = {}): SandboxAcpHostSpec {
  return {
    key: 'goal:g1',
    jobId: 'job12345678',
    prompt: 'do it',
    workspace: '/workspace/g1',
    command: 'agent',
    args: ['--x', "it's"],
    env: { SECRET: 'v' },
    signal: new AbortController().signal,
    appendLog: () => {},
    gate: async () => ({ outcome: 'selected', optionId: 'deny' }),
    relayDir: '/tmp/ethos-acp-test',
    ...over,
  };
}

async function collect(it: AsyncIterable<AgentEvent>): Promise<AgentEvent[]> {
  const out: AgentEvent[] = [];
  for await (const e of it) out.push(e);
  return out;
}

describe('SandboxAcpHost', () => {
  it('runs initialize, session/new, prompt and the permission round trip, in inbox order', async () => {
    const box = new FakeBox();
    const seen: unknown[] = [];
    const events = await collect(
      new SandboxAcpHost(box).run(
        spec({
          gate: async (r) => {
            seen.push(r.kind);
            return { outcome: 'selected', optionId: 'deny' };
          },
        }),
      ),
    );
    expect(events.some((e) => e.type === 'text_delta')).toBe(true);
    expect(events.at(-1)?.type).toBe('done');
    expect(seen).toEqual(['execute']);
    expect(box.permissionAnswer.result.outcome).toEqual({ outcome: 'selected', optionId: 'deny' });
    // host -> agent: strictly ascending seq, one per message
    expect(box.delivered.map((d) => d.name)).toEqual([1, 2, 3, 4].map(seqName));
    expect(box.delivered.map((d) => d.msg.method ?? 'response')).toEqual([
      'initialize',
      'session/new',
      'session/prompt',
      'response',
    ]);
    // env rides the long exec only; short execs carry none
    const long = box.execs.find((e) => e.cmd.includes('ethos-acp-relay'));
    expect(long?.env).toEqual({ SECRET: 'v' });
    expect(
      box.execs.filter((e) => !e.cmd.includes('ethos-acp-relay')).every((e) => !e.env.SECRET),
    ).toBe(true);
    expect(box.cleaned).toBe(true);
    // Only the relay cleanup is a teardown exec (it bypasses the sandbox cost cap).
    expect(
      box.execs.filter((e) => e.teardown).map((e) => e.cmd.includes('touch "$1/stop"')),
    ).toEqual([true]);
  });

  it('uses base64 argv chunks when stdin is unsupported, and reassembles large messages', async () => {
    const box = new FakeBox();
    box.stdin = false;
    const big = 'x'.repeat(5000);
    const events = await collect(
      new SandboxAcpHost(box, { argvChunkChars: 700 }).run(spec({ prompt: big })),
    );
    expect(events.at(-1)?.type).toBe('done');
    const prompt = box.delivered.find((d) => d.msg.method === 'session/prompt');
    expect(prompt?.msg.params.prompt[0].text).toBe(big);
    expect(box.execs.every((e) => e.stdin === undefined)).toBe(true);
    expect(box.execs.filter((e) => e.cmd.includes('.b64')).length).toBeGreaterThan(8);
  });

  it('reports acp_host_died with the exit when the relay ends mid-run', async () => {
    const box = new FakeBox();
    box.silentAgent = true;
    const p = collect(new SandboxAcpHost(box).run(spec()));
    await new Promise((r) => setTimeout(r, 30));
    box.relayEnd?.(3);
    const events = await p;
    expect(events.at(-1)).toMatchObject({ type: 'error', code: 'acp_host_died' });
    expect(box.cleaned).toBe(true);
  });

  it('reports acp_relay_write_failed when a write exec fails', async () => {
    const box = new FakeBox();
    box.failWrites = true;
    const events = await collect(new SandboxAcpHost(box).run(spec()));
    expect(events.at(-1)).toMatchObject({ type: 'error', code: 'acp_relay_write_failed' });
    expect(box.cleaned).toBe(true);
  });

  it('times the handshake out (acp_handshake_failed) and cleans up', async () => {
    const box = new FakeBox();
    box.silentAgent = true;
    const events = await collect(new SandboxAcpHost(box, { handshakeTimeoutMs: 50 }).run(spec()));
    expect(events.at(-1)).toMatchObject({ type: 'error', code: 'acp_handshake_failed' });
    expect(box.cleaned).toBe(true);
  });

  it('abort sends session/cancel, kills the long exec and runs the cleanup exec', async () => {
    const box = new FakeBox();
    const ac = new AbortController();
    const origGate = spec().gate;
    const events: AgentEvent[] = [];
    const p = (async () => {
      for await (const e of new SandboxAcpHost(box).run(
        spec({
          signal: ac.signal,
          gate: async (r) => {
            ac.abort(); // abort while the agent waits on the permission answer
            return origGate(r);
          },
        }),
      ))
        events.push(e);
    })();
    await p;
    expect(box.cleaned).toBe(true);
    expect(box.delivered.some((d) => d.msg.method === 'session/cancel')).toBe(true);
  });

  it('abort aborts the long exec signal', async () => {
    const box = new FakeBox();
    const ac = new AbortController();
    await collect(
      new SandboxAcpHost(box).run(
        spec({
          signal: ac.signal,
          gate: async () => {
            ac.abort();
            return { outcome: 'cancelled' };
          },
        }),
      ),
    );
    expect(box.longSignal?.aborted).toBe(true);
  });

  it('an already-aborted signal starts nothing: no relay exec, no writes', async () => {
    const box = new FakeBox();
    const ac = new AbortController();
    ac.abort();
    const events = await collect(new SandboxAcpHost(box).run(spec({ signal: ac.signal })));
    expect(events).toEqual([]);
    expect(box.execs).toEqual([]);
  });

  it('a write exec that never returns fails the run (acp_relay_write_failed) within the host timer', async () => {
    const box = new FakeBox();
    box.hangWrites = true;
    const t0 = Date.now();
    const events = await collect(new SandboxAcpHost(box, { writeTimeoutMs: 50 }).run(spec()));
    expect(events.at(-1)).toMatchObject({ type: 'error', code: 'acp_relay_write_failed' });
    expect(Date.now() - t0).toBeLessThan(5_000);
    expect(box.cleaned).toBe(true);
  });

  it('a write exec ending without an exit chunk is a failure, not a success', async () => {
    const box = new FakeBox();
    box.noExitOnWrites = true;
    const events = await collect(new SandboxAcpHost(box).run(spec()));
    expect(events.at(-1)).toMatchObject({ type: 'error', code: 'acp_relay_write_failed' });
  });

  it('abort while a write exec hangs still finishes and cleans up', async () => {
    const box = new FakeBox();
    box.hangWrites = true;
    const ac = new AbortController();
    setTimeout(() => ac.abort(), 30);
    await collect(
      new SandboxAcpHost(box, { writeTimeoutMs: 60_000 }).run(spec({ signal: ac.signal })),
    );
    expect(box.cleaned).toBe(true);
  }, 15_000);

  it('never throws when stdinSupported rejects: a final error event', async () => {
    const box = new FakeBox();
    box.stdinError = new Error('provider gone');
    const events = await collect(new SandboxAcpHost(box).run(spec()));
    expect(events.at(-1)).toMatchObject({ type: 'error', code: 'acp_relay_unsupported' });
    expect(box.execs.some((e) => e.cmd.includes('ethos-acp-relay'))).toBe(false);
  });

  it('an invalid relay dir is an error event, not a throw, and runs nothing', async () => {
    const box = new FakeBox();
    const events = await collect(new SandboxAcpHost(box).run(spec({ relayDir: '-evil' })));
    expect(events.at(-1)).toMatchObject({ type: 'error', code: 'acp_relay_dir_invalid' });
    expect(box.execs).toEqual([]);
  });

  it('probeAcpRelay returns the missing binaries', async () => {
    expect(await probeAcpRelay(new FakeBox(), 'k')).toEqual(['base64']);
  });
});

describe('relay builders', () => {
  it('quotes hostile argv safely', () => {
    expect(shQuote("a'b")).toBe(`'a'\\''b'`);
    const cmd = buildRelayCommand('/tmp/d', 'agent', ['$(rm -rf /)', "x'y"]);
    expect(cmd).toContain(`'$(rm -rf /)'`);
    expect(cmd).toContain(`'x'\\''y'`);
  });
  it('splits a message into ordered base64 pieces that rebuild it', () => {
    const msg = `${'é'.repeat(300)}\n`;
    const cmds = buildInboxWriteArgv('/tmp/d', 7, msg, 64);
    expect(cmds.length).toBeGreaterThan(2);
    const joined = cmds.map((c) => /'([A-Za-z0-9+/=]*)'$/.exec(c)?.[1] ?? '').join('');
    expect(Buffer.from(joined, 'base64').toString('utf8')).toBe(msg);
    expect(cmds.slice(0, -1).every((c) => !c.includes('base64 -d'))).toBe(true);
    expect(cmds.at(-1)).toContain('base64 -d');
    expect(cmds.every((c) => c.includes(seqName(7)))).toBe(true);
  });
  it('parseProbeOutput ignores noise', () => {
    expect(parseProbeOutput('mkfifo\n  \nbase64\nweird thing here\n')).toEqual([
      'mkfifo',
      'base64',
    ]);
  });
});
