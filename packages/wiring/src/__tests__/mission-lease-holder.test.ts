// A mission goal's planning turn, its seed and its plan guard run their box execs under the SAME holder
// the goal's run lease registered (`SandboxRuntime.holderOf`), not under the process holder. Before this,
// the seed claimed the box row as `process:<pid>:<uuid>`, so the plan turn's terminal (holder = the run
// lease, `holderFor`) was refused: "workspace goal:<id> is held by another holder; <lease> is superseded".
// Enforcer: the `boxes.managerFor` wrapper in `createMissionActBinding` (mission-act-binding.ts).
// A stale holder stays refused by the manager's claim (execution-sandbox manager.test.ts, ledger-port-suite).
import { DefaultHookRegistry } from '@ethosagent/core';
import type { GoalRunnerConfig } from '@ethosagent/goal-runner';
import type { AgentEvent } from '@ethosagent/types';
import { afterEach, describe, expect, it } from 'vitest';
import { createMissionActBinding } from '../mission-act-binding';
import { type GitRig, gitRig } from './mission-git-rig';

type RunPlan = NonNullable<GoalRunnerConfig['runPlan']>;

let rig: GitRig;
afterEach(() => rig.dispose());

interface Call {
  key: string;
  holder: string | undefined;
}

async function planWith(holderOf: ((key: string) => string | undefined) | undefined) {
  rig = gitRig({ mounted: false });
  const inner = (await rig.boxes.managerFor()) as unknown as {
    exec: (k: string, c: string, o: object) => Promise<unknown>;
  };
  const calls: Call[] = [];
  const sandbox = {
    managerFor: async () => ({
      capabilities: { stdin: true },
      exec: (key: string, cmd: string, o: object, ctx: { holder?: string } = {}) => {
        calls.push({ key, holder: ctx.holder });
        return inner.exec(key, cmd, o);
      },
    }),
    ...(holderOf ? { holderOf } : {}),
  };
  const binding = createMissionActBinding({
    sandbox: sandbox as never,
    hooks: new DefaultHookRegistry(),
    resolveGapMs: 1,
    hostGit: { stateDir: rig.stateDir, verifyRoot: rig.verifyRoot },
  });
  binding.bind(
    {
      runnerFor: async () => ({ kind: 'native' }),
      missionOfGoalKey: () => ({ missionId: 'm1', goalId: 'g1' }),
      gitRemoteOf: async () => undefined,
      workspaceFolderOf: async () => undefined,
      providerOf: async () => 'docker',
      noteFyi: () => undefined,
    } as never,
    undefined,
    () => true,
  );
  const native: RunPlan = () =>
    (async function* () {
      yield { type: 'done', text: 'ok', turnCount: 1 } as AgentEvent;
    })();
  const events: AgentEvent[] = [];
  for await (const e of binding.wrapPlan(native)('goal:g1:plan', 'plan it', {
    origin: 'mission:m1',
    abortSignal: new AbortController().signal,
    personalityId: 'engineer',
  } as never))
    events.push(e);
  return { calls, events };
}

describe('mission plan turn box holder', () => {
  it('seeds and guards the box under the goal run lease', async () => {
    const { calls, events } = await planWith((k) => (k === 'goal:g1' ? 'runner-a:1' : undefined));
    expect(events.some((e) => e.type === 'error')).toBe(false);
    const goalCalls = calls.filter((c) => c.key === 'goal:g1');
    expect(goalCalls.length).toBeGreaterThan(0);
    expect(goalCalls.map((c) => c.holder)).toEqual(goalCalls.map(() => 'runner-a:1'));
  });

  it('with no lease registered the exec carries no holder (process holder, as before)', async () => {
    const { calls } = await planWith(() => undefined);
    expect(calls.filter((c) => c.key === 'goal:g1').every((c) => c.holder === undefined)).toBe(
      true,
    );
  });
});
