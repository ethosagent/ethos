// A mission goal's planning turn, its seed and its plan guard run their box execs under the SAME holder
// the goal's run lease registered (`SandboxRuntime.holderOf`), not under the process holder. Before this,
// the seed claimed the box row as `process:<pid>:<uuid>`, so the plan turn's terminal (holder = the run
// lease, `holderFor`) was refused: "workspace goal:<id> is held by another holder; <lease> is superseded".
// Enforcer: the `boxesFor` wrapper in `createMissionActBinding` (mission-act-binding.ts); a native turn
// captures its lease once at turn start, so a holder change mid-turn does not move its undo (pinned below).
// A resumed run (a new lease) takes over the box row through the in-process handover,
// `SandboxLifecycleManager.adopt` (execution-sandbox lifecycle-rows.ts `adoptHold`), called from
// `createSandboxGoalPort.prefetch`; pinned by goal-workspace-port.test.ts and manager.test.ts.
// A stale or foreign holder stays refused by the manager's claim (manager.test.ts, ledger-port-suite).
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

async function planWith(
  holderOf: ((key: string) => string | undefined) | undefined,
  during?: () => void,
) {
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
      during?.();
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

  it('the turn captures its lease once: a holder change mid-turn does not move the undo', async () => {
    let lease: string | undefined = 'runner-a:1';
    const { calls } = await planWith(
      () => lease,
      () => {
        lease = 'runner-b:2'; // a resumed run registers its lease while this turn is still running
      },
    );
    const goalCalls = calls.filter((c) => c.key === 'goal:g1');
    expect(goalCalls.length).toBeGreaterThan(1);
    expect(goalCalls.map((c) => c.holder)).toEqual(goalCalls.map(() => 'runner-a:1'));
  });

  it('with no lease registered the exec carries no holder (process holder, as before)', async () => {
    const { calls } = await planWith(() => undefined);
    expect(calls.filter((c) => c.key === 'goal:g1').every((c) => c.holder === undefined)).toBe(
      true,
    );
  });
});
