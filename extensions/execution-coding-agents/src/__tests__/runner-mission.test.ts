// AcpJobRunner's mission path (Task 2.4b): a job that belongs to a mission runs through
// SandboxAcpHost in the mission's box `mission:<id>`, with one worktree per goal, never on the host
// docker backend. A job that is not a mission's is untouched by it.

import type {
  AgentEvent,
  BackgroundJob,
  ExecChunk,
  JobRunnerContext,
  Logger,
  PersonalityConfig,
} from '@ethosagent/types';
import { describe, expect, it } from 'vitest';
import type { AcpGatePolicy } from '../acp-gate';
import { buildMissionWorktreeCommand, missionWorktreeDir } from '../mission-workspace';
import { AcpJobRunner } from '../runner';
import type { SandboxExecPort } from '../sandbox-host';

const log: Logger = {
  debug: () => {},
  info: () => {},
  warn: () => {},
  error: () => {},
  child: () => log,
};

const job = (over: Partial<BackgroundJob> = {}): BackgroundJob =>
  ({
    id: 'job-abcdef01',
    owner: 't',
    parentSessionKey: 'goal:g1:1',
    rootSessionKey: 'goal:g1:1',
    childSessionKey: 'goal:g1:1:job:x',
    personalityId: 'scribe',
    depth: 1,
    status: 'running',
    prompt: 'build it',
    spendUsd: 0,
    createdAt: 0,
    runner: 'claude',
    ...over,
  }) as BackgroundJob;

const ctx = (): JobRunnerContext =>
  ({
    signal: new AbortController().signal,
    appendLog: () => {},
    steerSink: { push: () => true, drain: () => [], depth: () => 0 },
    markTainted: () => {},
  }) as unknown as JobRunnerContext;

class Port implements SandboxExecPort {
  readonly execs: Array<{ key: string; cmd: string; cwd?: string }> = [];
  worktreeExit = 0;
  async stdinSupported(): Promise<boolean> {
    return true;
  }
  exec(key: string, cmd: string, o: { cwd?: string }): AsyncIterable<ExecChunk> {
    this.execs.push({ key, cmd, ...(o.cwd !== undefined ? { cwd: o.cwd } : {}) });
    const code = cmd.includes('worktree add') ? this.worktreeExit : 1;
    return (async function* () {
      yield { stream: 'exit', code } as ExecChunk;
    })();
  }
}

/**
 * A port whose relay answers like a real ACP agent: initialize, session/new, then a
 * `session/request_permission` for a shell call, and it records what the host answered.
 */
class RelayPort extends Port {
  answer: unknown;
  private q: ExecChunk[] = [];
  private wake: (() => void) | null = null;
  private send(obj: unknown): void {
    this.q.push({ stream: 'stdout', data: `${JSON.stringify(obj)}\n` });
    this.wake?.();
  }
  private deliver(line: string): void {
    const msg = JSON.parse(line) as { id?: number; method?: string; result?: unknown };
    if (msg.method === 'initialize') {
      this.send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1 } });
    } else if (msg.method === 'session/new') {
      this.send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 's1' } });
    } else if (msg.method === 'session/prompt') {
      this.promptId = msg.id;
      this.send({
        jsonrpc: '2.0',
        id: 900,
        method: 'session/request_permission',
        params: {
          sessionId: 's1',
          toolCall: {
            toolCallId: 'tc1',
            kind: 'execute',
            title: 'Bash',
            rawInput: { command: 'rm -rf build' },
          },
          options: [
            { optionId: 'allow', name: 'Allow', kind: 'allow_once' },
            { optionId: 'deny', name: 'Deny', kind: 'reject_once' },
          ],
        },
      });
    } else if (msg.id === 900) {
      this.answer = msg.result;
      this.send({ jsonrpc: '2.0', id: this.promptId, result: { stopReason: 'end_turn' } });
    }
  }
  private promptId: number | undefined;
  exec(
    key: string,
    cmd: string,
    o: { cwd?: string; stdin?: string; signal?: AbortSignal },
  ): AsyncIterable<ExecChunk> {
    if (cmd.includes('worktree add')) return super.exec(key, cmd, o);
    this.execs.push({ key, cmd, ...(o.cwd !== undefined ? { cwd: o.cwd } : {}) });
    const self = this;
    if (cmd.includes('ethos-acp-relay')) {
      return (async function* () {
        for (;;) {
          while (self.q.length) yield self.q.shift() as ExecChunk;
          if (o.signal?.aborted) return;
          await new Promise<void>((r) => {
            self.wake = r;
            o.signal?.addEventListener('abort', () => r(), { once: true });
          });
        }
      })();
    }
    if (o.stdin !== undefined) this.deliver(o.stdin);
    return (async function* () {
      yield { stream: 'exit', code: 0 } as ExecChunk;
    })();
  }
}

function make(
  over: {
    port?: Port;
    actionable?: boolean;
    mission?: boolean;
    gate?: AcpGatePolicy;
    personality?: PersonalityConfig;
  } = {},
) {
  const port = over.port ?? new Port();
  const host = { backendTouched: 0 };
  const wrapped: Array<{ inner: AcpGatePolicy; missionId: string }> = [];
  const wrappedCalls: string[] = [];
  const canStartCalls: Array<{ missionId: string; runnerName: string }> = [];
  const runner = new AcpJobRunner({
    backend: {
      mountsFor: () => {
        host.backendTouched++;
        return [];
      },
      isAvailable: async () => true,
    },
    resolvePersonality: () => ({ id: 'scribe', name: 'Scribe' }) as unknown as PersonalityConfig,
    ethosHome: '/nonexistent-home',
    cwd: '/nonexistent-cwd',
    image: 'img',
    command: 'agent',
    logger: log,
    ...(over.mission === false
      ? {}
      : {
          mission: {
            resolve: (j: BackgroundJob) =>
              j.parentSessionKey.startsWith('goal:') ? { missionId: 'm1', goalId: 'g1' } : null,
            canStart: async (missionId: string, runnerName: string) => {
              canStartCalls.push({ missionId, runnerName });
              return over.actionable === false
                ? { ok: false as const, code: 'mission_paused' }
                : { ok: true as const };
            },
            wrapGate: (inner: AcpGatePolicy, missionId: string) => {
              wrapped.push({ inner, missionId });
              return async (req) => {
                wrappedCalls.push(req.digest);
                return inner(req);
              };
            },
            port,
          },
        }),
    ...(over.gate ? { gate: over.gate } : {}),
    ...(over.personality ? { resolvePersonality: () => over.personality } : {}),
  });
  return { runner, port, host, wrapped, wrappedCalls, canStartCalls };
}

async function events(it: AsyncIterable<AgentEvent>): Promise<AgentEvent[]> {
  const out: AgentEvent[] = [];
  for await (const e of it) out.push(e);
  return out;
}

describe('AcpJobRunner mission path', () => {
  it('gives the goal its own worktree in the mission box and runs the relay there', async () => {
    const { runner, port, host, wrapped, canStartCalls } = make();
    await events(runner.run(job(), ctx()));
    // The mission id comes from the job's resolution, and the gate is told it: no lookup to fail open.
    expect(wrapped.map((w) => w.missionId)).toEqual(['m1']);
    expect(canStartCalls).toEqual([{ missionId: 'm1', runnerName: 'claude' }]);
    expect(port.execs[0]).toMatchObject({ key: 'mission:m1' });
    expect(port.execs[0]?.cmd).toContain("git -C '/workspace/repo' worktree add --detach");
    expect(port.execs[0]?.cmd).toContain("'/workspace/goals/g1'");
    const relay = port.execs.find((e) => e.cmd.includes('ethos-acp-relay'));
    expect(relay).toMatchObject({ key: 'mission:m1', cwd: '/workspace/goals/g1' });
    expect(host.backendTouched).toBe(0);
    expect(wrapped).toHaveLength(1);
  });

  it('a failed worktree add is an error event and starts no relay', async () => {
    const port = new Port();
    port.worktreeExit = 128;
    const { runner } = make({ port });
    const out = await events(runner.run(job(), ctx()));
    expect(out).toEqual([expect.objectContaining({ type: 'error', code: 'acp_worktree_failed' })]);
    expect(port.execs.some((e) => e.cmd.includes('ethos-acp-relay'))).toBe(false);
  });

  it('a mission that is not actionable starts nothing', async () => {
    const { runner, port } = make({ actionable: false });
    const out = await events(runner.run(job(), ctx()));
    expect(out).toEqual([
      expect.objectContaining({ type: 'error', code: 'mission_not_actionable:mission_paused' }),
    ]);
    expect(port.execs).toEqual([]);
  });

  it('a deny rule refuses before the mission gate is consulted (gate order, real runner)', async () => {
    const port = new RelayPort();
    const consulted: string[] = [];
    const { runner, wrappedCalls } = make({
      port,
      personality: {
        id: 'scribe',
        name: 'Scribe',
        safety: { denyRules: ['rm -rf'] },
      } as unknown as PersonalityConfig,
      gate: async (req) => {
        consulted.push(`router:${req.digest}`);
        return { outcome: 'selected', optionId: 'allow' };
      },
    });
    const out = await events(runner.run(job(), ctx()));
    expect(out.some((e) => e.type === 'error')).toBe(false);
    expect(port.answer).toEqual({ outcome: { outcome: 'selected', optionId: 'deny' } });
    expect(wrappedCalls).toEqual([]);
    expect(consulted).toEqual([]);
  });

  it('a call past the deny rules reaches the mission gate wrapper, then the router gate', async () => {
    const port = new RelayPort();
    const seen: string[] = [];
    const { runner, wrapped, wrappedCalls } = make({
      port,
      personality: {
        id: 'scribe',
        name: 'Scribe',
        safety: { denyRules: ['never-matches'] },
      } as unknown as PersonalityConfig,
      gate: async () => {
        seen.push('router');
        return { outcome: 'selected', optionId: 'allow' };
      },
    });
    await events(runner.run(job(), ctx()));
    expect(wrapped).toHaveLength(1);
    expect(wrappedCalls).toHaveLength(1);
    expect(seen).toEqual(['router']);
    expect(port.answer).toEqual({ outcome: { outcome: 'selected', optionId: 'allow' } });
  });

  it('a job that is not a mission goal takes the docker path', async () => {
    const { runner, port, host } = make();
    // No fs_reach on the fake personality, so the docker path refuses before it touches anything:
    // the point is that the sandbox port was never used.
    await expect(events(runner.run(job({ parentSessionKey: 'cli:x' }), ctx()))).rejects.toThrow(
      /reach|workspace/i,
    );
    expect(port.execs).toEqual([]);
    expect(host.backendTouched).toBe(0);
  });
});

describe('mission worktree builders', () => {
  it('missionWorktreeDir refuses an unsafe goal id or directory', () => {
    expect(missionWorktreeDir('/workspace/goals', 'g-1_a')).toBe('/workspace/goals/g-1_a');
    expect(() => missionWorktreeDir('/workspace/goals', '../x')).toThrow(/unsafe goal id/);
    expect(() => missionWorktreeDir('/w; rm -rf /', 'g1')).toThrow(/unsafe directory/);
    expect(() => missionWorktreeDir('/w/../x', 'g1')).toThrow(/unsafe directory/);
  });

  it('the worktree command is idempotent and quotes its paths', () => {
    const cmd = buildMissionWorktreeCommand('/workspace/repo', '/workspace/goals/g1');
    expect(cmd).toContain("test -e '/workspace/goals/g1'/.git ||");
    expect(() => buildMissionWorktreeCommand('/r; x', '/workspace/goals/g1')).toThrow();
  });
});
