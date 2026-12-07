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

function make(over: { port?: Port; actionable?: boolean; mission?: boolean } = {}) {
  const port = over.port ?? new Port();
  const host = { backendTouched: 0 };
  const wrapped: AcpGatePolicy[] = [];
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
            canStart: async () =>
              over.actionable === false
                ? { ok: false as const, code: 'mission_paused' }
                : { ok: true as const },
            wrapGate: (inner: AcpGatePolicy) => {
              wrapped.push(inner);
              return inner;
            },
            port,
          },
        }),
  });
  return { runner, port, host, wrapped };
}

async function events(it: AsyncIterable<AgentEvent>): Promise<AgentEvent[]> {
  const out: AgentEvent[] = [];
  for await (const e of it) out.push(e);
  return out;
}

describe('AcpJobRunner mission path', () => {
  it('gives the goal its own worktree in the mission box and runs the relay there', async () => {
    const { runner, port, host, wrapped } = make();
    await events(runner.run(job(), ctx()));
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
