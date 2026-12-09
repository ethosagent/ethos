// A version's verify goal ("Verify vN on main", `isVersionVerifyItem`) only re-runs the version's locked
// checks against the default branch: its attempt runs NO coding turn, so nothing is changed, committed or
// pushed. Live: goal g_131bc49ffca14f7c ran a full coding agent (21 tool calls, ~$2.19) and pushed an empty
// commit "verify login page demo". Enforcers: runner `verify` (`MissionActRuntime.runnerFor`,
// compose-missions-act.ts) and `MissionActBinding.wrapAttempt` / `verifyOnly` (mission-act-binding.ts); the
// goal runner's side (no `no_work` for it, pass or fail on the checks) is pinned by goal-runner no-work.test.ts.
// The planning turn (drafting the checks) runs as for any native goal (goal-plan-mission.test.ts).

import { execFileSync } from 'node:child_process';
import { DefaultHookRegistry } from '@ethosagent/core';
import type { GoalRunnerConfig } from '@ethosagent/goal-runner';
import type { AgentEvent } from '@ethosagent/types';
import { afterEach, describe, expect, it } from 'vitest';
import { createMissionActBinding, VERIFY_ONLY_ATTEMPT_TEXT } from '../mission-act-binding';
import { activate, actRig, charterYaml } from './mission-act-rig';
import { type GitRig, gitRig } from './mission-git-rig';

type RunAttempt = NonNullable<GoalRunnerConfig['runAttempt']>;

let rig: GitRig;
afterEach(() => rig.dispose());

function verifyBinding(kind: 'verify' | 'native') {
  rig = gitRig({ bareMain: true });
  const binding = createMissionActBinding({
    sandbox: rig.boxes as never,
    hooks: new DefaultHookRegistry(),
    resolveGapMs: 1,
    hostGit: { stateDir: rig.stateDir, verifyRoot: rig.verifyRoot },
  });
  binding.bind(
    {
      runnerFor: async () => ({ kind }),
      isVerifyGoal: () => kind === 'verify',
      missionOfGoalKey: () => ({ missionId: 'm1', goalId: 'g1' }),
      gitRemoteOf: async () => rig.bare,
      earlierWorkOf: async () => undefined,
      workspaceFolderOf: async () => undefined,
      providerOf: async () => 'docker',
      noteFyi: () => undefined,
    } as never,
    undefined,
    () => true,
  );
  const coderCalls: string[] = [];
  // The coding turn: it would commit (as the live verify goal did). A verify goal must never reach it.
  const coder: RunAttempt = (sessionKey) =>
    (async function* () {
      coderCalls.push(sessionKey);
      rig.boxGit('commit', '-q', '--allow-empty', '-m', 'verify login page demo');
      yield { type: 'done', text: 'coded', turnCount: 3 } as AgentEvent;
    })();
  return { binding, coder, coderCalls };
}

async function attempt(binding: ReturnType<typeof verifyBinding>['binding'], coder: RunAttempt) {
  const events: AgentEvent[] = [];
  for await (const e of binding.wrapAttempt(coder)('goal:g1:attempt-1', 'verify v1', {
    origin: 'mission:m1',
    abortSignal: new AbortController().signal,
    personalityId: 'engineer',
  } as never))
    events.push(e);
  return events;
}

const mainHead = () =>
  execFileSync('git', ['--git-dir', rig.bare, 'rev-parse', 'refs/heads/main'], {
    encoding: 'utf8',
  }).trim();

describe('a version verify goal attempt', () => {
  it('runs no coding turn and makes no commit: the box stays at the seeded main head', async () => {
    const { binding, coder, coderCalls } = verifyBinding('verify');
    const events = await attempt(binding, coder);
    expect(coderCalls).toEqual([]);
    expect(events).toEqual([
      { type: 'text_delta', text: VERIFY_ONLY_ATTEMPT_TEXT },
      { type: 'done', text: VERIFY_ONLY_ATTEMPT_TEXT, turnCount: 0 },
    ]);
    // No model, so no usage event and no tool call: nothing is spent on the attempt.
    expect(events.some((e) => e.type === 'usage' || e.type === 'tool_start')).toBe(false);
    expect(rig.boxGit('rev-parse', 'HEAD')).toBe(mainHead());
    expect(rig.boxGit('rev-parse', '--abbrev-ref', 'HEAD')).toBe('mission/g1');
    expect(rig.boxCalls.some((c) => /\bgit\b.*\bcommit\b/.test(c.cmd))).toBe(false);
  });

  it("is verified at main's head: materialize hands the verifier the seeded main commit", async () => {
    const { binding, coder } = verifyBinding('verify');
    await attempt(binding, coder);
    const m = await binding.materialize({ id: 'g1' });
    expect(m).toMatchObject({ ok: true, sha: mainHead() });
  });

  it('verifyOnly names only a mission verify goal', () => {
    const { binding } = verifyBinding('verify');
    expect(binding.verifyOnly({ id: 'g1', origin: 'mission:m1' })).toBe(true);
    expect(binding.verifyOnly({ id: 'g1', origin: 'cli' })).toBe(false);
    expect(verifyBinding('native').binding.verifyOnly({ id: 'g1', origin: 'mission:m1' })).toBe(
      false,
    );
  });

  // The composed runtime: runnerFor answers `verify` for a vv item whatever coding agent the charter
  // names, and isVerifyGoal (the goal runner's `verifyOnly`) names it and no other goal.
  it('the composed runtime puts a vv item on the verify runner and names only it verifyOnly', async () => {
    rig = gitRig();
    const r = actRig();
    try {
      await activate(r, 'm1', charterYaml('m1', { level: 1 }));
      const goal = (title: string) =>
        r.goals.create({
          userId: 'u',
          personalityId: 'engineer',
          origin: 'mission:m1',
          title,
          goalText: title,
        });
      const vv = goal('Verify v0 on main');
      const build = goal('Build it');
      const raw = r.rawStore();
      for (const [id, g] of [
        ['vv-v0-000000000000', vv],
        ['plan-v0-000000000000', build],
      ] as const) {
        raw.insertBacklogItem({
          id,
          missionId: 'm1',
          versionId: 'v0',
          sourceKind: 'plan',
          title: g.title,
          bodyMd: g.title,
          kind: 'code',
          rank: 1,
        });
        raw.setBacklogState(id, 'in_goal', undefined, g.id);
      }
      expect(await r.rt.act.runnerFor(vv.id)).toEqual({ kind: 'verify' });
      expect(await r.rt.act.runnerFor(build.id)).not.toEqual({ kind: 'verify' });
      expect(r.binding.verifyOnly(vv)).toBe(true);
      expect(r.binding.verifyOnly(build)).toBe(false);
    } finally {
      await r.dispose();
    }
  });

  it('a build goal (runner native) still runs its coding turn', async () => {
    const { binding, coder, coderCalls } = verifyBinding('native');
    await attempt(binding, coder);
    expect(coderCalls).toEqual(['goal:g1:attempt-1']);
  });
});
