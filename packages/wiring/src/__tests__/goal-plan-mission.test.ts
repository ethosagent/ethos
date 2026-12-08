// ADR 0015 (G-MSN-EXEC): a mission goal's PLANNING turn (`goal:<id>:plan`) looks at the repo in the
// box. Enforcers pinned here: `MissionActBinding.wrapPlan` (the one place that sets `containedExec`
// for a plan, beside `attempt`), `createGoalPlan` (forwards it as `readmitContainedExec` for a
// mission origin only, strips the host file tools), and `createGoalAttempt` (same host-file strip).
// Core's side (`admitsMissionContainedExec` admits the plan key) is pinned by
// packages/core/src/__tests__/mission-exec-readmit.test.ts.

import { DefaultHookRegistry, type RunOptions } from '@ethosagent/core';
import type { GoalRunnerConfig } from '@ethosagent/goal-runner';
import { HOST_FS_TOOLS } from '@ethosagent/mission-runner';
import type { AgentEvent, PersonalityConfig } from '@ethosagent/types';
import { describe, expect, it } from 'vitest';
import { createGoalAttempt, createGoalPlan } from '../goal-attempt';
import { goalToolsetExclude } from '../goal-audience';
import { createMissionActBinding } from '../mission-act-binding';

type RunPlan = NonNullable<GoalRunnerConfig['runPlan']>;
const PLAN_KEY = 'goal:g1:plan';
const ATTEMPT_KEY = 'goal:g1:attempt-1';
const PERSONALITY = {
  id: 'engineer',
  name: 'Engineer',
  toolset: ['read_file', 'write_file', 'search_files', 'terminal', 'web_search'],
} as unknown as PersonalityConfig;

const personalities = { get: (id: string) => (id === 'engineer' ? PERSONALITY : undefined) };
const privateChats = { has: () => false } as never;
const planToolset = (t: readonly string[] | undefined): string[] => [
  ...(t ?? []).filter((x) => ['read_file', 'search_files', 'web_search'].includes(x)),
  'goal_propose_checks',
];

function fakeLoop() {
  const runs: Array<{ message: string; opts: RunOptions }> = [];
  return {
    runs,
    loop: {
      run(message: string, opts: RunOptions): AsyncGenerator<AgentEvent> {
        runs.push({ message, opts });
        return (async function* () {
          yield { type: 'done', text: 'ok', turnCount: 1 } as AgentEvent;
        })();
      },
    },
  };
}

async function drain(it: AsyncIterable<AgentEvent>): Promise<AgentEvent[]> {
  const out: AgentEvent[] = [];
  for await (const e of it) out.push(e);
  return out;
}

/** A binding whose act resolves a native runner and whose `contained` answers `boxed`. */
function bound(boxed: boolean) {
  const b = createMissionActBinding({
    sandbox: { managerFor: () => ({}) as never },
    hooks: new DefaultHookRegistry(),
    resolveGapMs: 1,
  });
  b.bind(
    {
      runnerFor: async () => ({ kind: 'native' }),
      missionOfGoalKey: () => null,
      gate: () => ({}),
    } as never,
    undefined,
    () => boxed,
  );
  return b;
}

const planArgs = (origin: string | undefined): Parameters<RunPlan> => [
  PLAN_KEY,
  'plan it',
  { origin, abortSignal: new AbortController().signal, personalityId: 'engineer' } as never,
];

describe('a mission goal planning turn', () => {
  it('is readmitted contained exec, offered terminal and no host file tool, told where the repo is', async () => {
    const { loop, runs } = fakeLoop();
    const b = bound(true);
    const run = b.wrapPlan(createGoalPlan({ loop, personalities, privateChats, planToolset }));
    await drain(run(...planArgs('mission:m1')));
    const { message, opts } = runs[0] ?? { message: '', opts: {} as RunOptions };
    expect(opts.readmitContainedExec).toBe('mission-goal');
    expect(opts.skipMemoryPrefetch).toBe(true);
    expect(opts.skipProjectContext).toBe(true);
    expect(opts.toolsetOverride).toContain('terminal');
    expect(opts.toolsetOverride).toContain('goal_propose_checks');
    for (const t of HOST_FS_TOOLS) expect(opts.toolsetOverride).not.toContain(t);
    for (const t of HOST_FS_TOOLS) expect(opts.toolsetExclude).toContain(t);
    expect(message).toContain('/workspace/repo');
    expect(message).toMatch(/terminal/);
  });

  it('is not readmitted when the exec is not shown to run in the box (and gets no terminal)', async () => {
    const { loop, runs } = fakeLoop();
    const run = bound(false).wrapPlan(
      createGoalPlan({ loop, personalities, privateChats, planToolset }),
    );
    await drain(run(...planArgs('mission:m1')));
    const opts = runs[0]?.opts;
    expect(opts?.readmitContainedExec).toBeUndefined();
    expect(opts?.toolsetOverride).not.toContain('terminal');
    expect(runs[0]?.message).toBe('plan it');
    for (const t of HOST_FS_TOOLS) expect(opts?.toolsetOverride).not.toContain(t);
  });

  it('refuses to run before the mission runtime is bound', async () => {
    const { loop, runs } = fakeLoop();
    const b = createMissionActBinding({
      sandbox: { managerFor: () => ({}) as never },
      hooks: new DefaultHookRegistry(),
    });
    const run = b.wrapPlan(createGoalPlan({ loop, personalities, privateChats, planToolset }));
    expect(await drain(run(...planArgs('mission:m1')))).toMatchObject([
      { type: 'error', code: 'mission_act_unbound' },
    ]);
    expect(runs).toEqual([]);
  });
});

describe('a non-mission goal planning turn is unchanged', () => {
  it.each(['web', 'cli', 'telegram:-100200', undefined])(
    'origin %s: read-only toolset as before, no readmit, no terminal',
    async (origin) => {
      const { loop, runs } = fakeLoop();
      const run = bound(true).wrapPlan(
        createGoalPlan({ loop, personalities, privateChats, planToolset }),
      );
      await drain(run(...planArgs(origin)));
      const { message, opts } = runs[0] ?? { message: '', opts: {} as RunOptions };
      expect(opts.readmitContainedExec).toBeUndefined();
      expect(opts.skipMemoryPrefetch).toBeUndefined();
      expect(opts.skipProjectContext).toBeUndefined();
      expect(opts.toolsetOverride).toEqual([
        'read_file',
        'search_files',
        'web_search',
        'goal_propose_checks',
      ]);
      expect(opts.toolsetExclude).toEqual(goalToolsetExclude(origin));
      expect(message).toBe('plan it');
    },
  );
});

describe('a mission goal ATTEMPT turn', () => {
  it('is told where the repo is when boxed; a normal goal attempt is unchanged', async () => {
    const { loop, runs } = fakeLoop();
    const b = bound(true);
    const run = b.wrapAttempt(
      createGoalAttempt({ loop, personalities, privateChats, toolset: b.toolset }),
    );
    const o = (origin: string) =>
      ({ origin, abortSignal: new AbortController().signal, personalityId: 'engineer' }) as never;
    await drain(run(ATTEMPT_KEY, 'do it', o('mission:m1')));
    await drain(run(ATTEMPT_KEY, 'do it', o('web')));
    const [mission, plain] = runs;
    expect(mission?.opts.readmitContainedExec).toBe('mission-goal');
    expect(mission?.message).toContain('/workspace/repo');
    // Verification checks only a clean committed HEAD: the coder is told to commit (no auto-commit).
    expect(mission?.message).toContain('git add -A && git commit -m "<what you did>"');
    expect(mission?.message).toContain('uncommitted files fail the attempt');
    expect(plain?.message).not.toContain('git commit');
    expect(mission?.opts.toolsetOverride).toContain('terminal');
    for (const t of HOST_FS_TOOLS) {
      expect(mission?.opts.toolsetOverride).not.toContain(t);
      expect(mission?.opts.toolsetExclude).toContain(t);
    }
    expect(plain?.opts.readmitContainedExec).toBeUndefined();
    expect(plain?.message).toBe('do it');
    expect(plain?.opts.toolsetOverride).toContain('read_file');
  });
});
