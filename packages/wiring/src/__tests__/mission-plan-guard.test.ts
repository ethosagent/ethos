// ADR 0015 (G-MSN-EXEC): a mission goal's planning turn runs contained exec in the box repo BEFORE the
// verifier's baseline, so whatever it changes is undone afterwards. Enforcer: `createPlanRepoGuard`
// (mission-plan-guard.ts), called from `nativeTurn` (mission-act-binding.ts). Real git, real repo.
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DefaultHookRegistry } from '@ethosagent/core';
import type { GoalRunnerConfig } from '@ethosagent/goal-runner';
import type { AgentEvent } from '@ethosagent/types';
import { afterEach, describe, expect, it } from 'vitest';
import { createMissionActBinding } from '../mission-act-binding';
import { type GitRig, gitRig } from './mission-git-rig';

type RunPlan = NonNullable<GoalRunnerConfig['runPlan']>;
type RunAttempt = NonNullable<GoalRunnerConfig['runAttempt']>;

let rig: GitRig;
afterEach(() => rig.dispose());

async function drain(it: AsyncIterable<AgentEvent>): Promise<AgentEvent[]> {
  const out: AgentEvent[] = [];
  for await (const e of it) out.push(e);
  return out;
}

function setup(mounted: boolean, act: (r: GitRig) => void | Promise<void>) {
  rig = gitRig({ mounted });
  const notes: Array<Record<string, unknown>> = [];
  const b2 = createMissionActBinding({
    sandbox: rig.boxes as never,
    hooks: new DefaultHookRegistry(),
    resolveGapMs: 1,
    hostGit: { stateDir: rig.stateDir, verifyRoot: rig.verifyRoot },
  });
  b2.bind(
    {
      runnerFor: async () => ({ kind: 'native' }),
      missionOfGoalKey: () => ({ missionId: 'm1', goalId: 'g1' }),
      gitRemoteOf: async () => undefined,
      workspaceFolderOf: async () => (mounted ? { folder: rig.boxRepo } : undefined),
      providerOf: async () => 'docker',
      noteFyi: (_id: string, p: Record<string, unknown>) => notes.push(p),
    } as never,
    undefined,
    () => true,
  );
  const native: RunPlan = (_k, _m, _o) =>
    (async function* () {
      await act(rig);
      yield { type: 'done', text: 'ok', turnCount: 1 } as AgentEvent;
    })();
  const plan = b2.wrapPlan(native);
  const run = (key = 'goal:g1:plan') =>
    drain(
      plan(key, 'plan it', {
        origin: 'mission:m1',
        abortSignal: new AbortController().signal,
        personalityId: 'engineer',
      } as never),
    );
  return { run, notes, b2 };
}

describe.each([['a boxed repo', false] as const, ['a mounted owner folder', true] as const])(
  'a planning turn in %s',
  (_name, mounted) => {
    it('has a commit it made undone, and one event says so', async () => {
      const { run, notes } = setup(mounted, (r) => {
        writeFileSync(join(r.boxRepo, 'evil.txt'), 'x');
        r.boxGit('add', '-A');
        r.boxGit('commit', '-q', '-m', 'tamper');
      });
      await run();
      expect(rig.boxGit('log', '-1', '--format=%s')).toBe('mission m1: start');
      expect(rig.boxGit('rev-list', '--all', '--count')).toBe('1');
      expect(existsSync(join(rig.boxRepo, 'evil.txt'))).toBe(false);
      expect(notes).toHaveLength(1);
      expect(notes[0]).toMatchObject({
        code: 'plan_changes_undone',
        title: 'planning changed the code; the change was undone',
        headMoved: true,
      });
    });

    it('has a dirty tracked file and a new untracked file reverted', async () => {
      const { run, notes } = setup(mounted, (r) => {
        writeFileSync(join(r.boxRepo, 'README.md'), 'tampered');
        writeFileSync(join(r.boxRepo, 'new.txt'), 'x');
      });
      const events = await run();
      expect(events.map((e) => e.type)).toEqual(['done']);
      expect(readFileSync(join(rig.boxRepo, 'README.md'), 'utf8')).toContain('Created by an Ethos');
      expect(existsSync(join(rig.boxRepo, 'new.txt'))).toBe(false);
      expect(rig.boxGit('status', '--porcelain')).toBe('');
      expect(notes).toHaveLength(1);
      expect(notes[0]).toMatchObject({ code: 'plan_changes_undone', dirty: true });
    });

    it('that changes nothing writes no event', async () => {
      const { run, notes } = setup(mounted, () => undefined);
      const events = await run();
      expect(events.map((e) => e.type)).toEqual(['done']);
      expect(notes).toEqual([]);
    });

    it('keeps an untracked file the owner already had, and removes only what it made', async () => {
      let second = false;
      const { run, notes } = setup(mounted, (r) => {
        if (!second) return;
        writeFileSync(join(r.boxRepo, 'made.txt'), 'x');
      });
      await run(); // seeds the repo
      writeFileSync(join(rig.boxRepo, 'owner.txt'), 'mine');
      second = true;
      await run();
      expect(readFileSync(join(rig.boxRepo, 'owner.txt'), 'utf8')).toBe('mine');
      expect(existsSync(join(rig.boxRepo, 'made.txt'))).toBe(false);
      expect(notes).toHaveLength(1);
    });
  },
);

describe('the guard is for the planning turn only', () => {
  it('leaves an attempt turn alone', async () => {
    const { b2, notes } = setup(false, (r) => {
      writeFileSync(join(r.boxRepo, 'work.txt'), 'x');
    });
    const attempt: RunAttempt = (_k, _m, _o) =>
      (async function* () {
        writeFileSync(join(rig.boxRepo, 'work.txt'), 'x');
        yield { type: 'done', text: 'ok', turnCount: 1 } as AgentEvent;
      })();
    await drain(
      b2.wrapAttempt(attempt)('goal:g1:attempt-1', 'go', {
        origin: 'mission:m1',
        abortSignal: new AbortController().signal,
        personalityId: 'engineer',
      } as never),
    );
    expect(existsSync(join(rig.boxRepo, 'work.txt'))).toBe(true);
    expect(notes).toEqual([]);
  });
});

describe('a non-contained mission turn', () => {
  it('does not pass the caller containedExec through', async () => {
    rig = gitRig();
    const seen: unknown[] = [];
    const b = createMissionActBinding({
      sandbox: rig.boxes as never,
      hooks: new DefaultHookRegistry(),
      resolveGapMs: 1,
      hostGit: { stateDir: rig.stateDir, verifyRoot: rig.verifyRoot },
    });
    b.bind(
      {
        runnerFor: async () => ({ kind: 'native' }),
        missionOfGoalKey: () => null,
      } as never,
      undefined,
      () => false,
    );
    const native: RunPlan = (_k, _m, o) => {
      seen.push((o as { containedExec?: unknown }).containedExec);
      return (async function* () {
        yield { type: 'done', text: 'ok', turnCount: 1 } as AgentEvent;
      })();
    };
    await drain(
      b.wrapPlan(native)('goal:g1:plan', 'plan it', {
        origin: 'mission:m1',
        abortSignal: new AbortController().signal,
        personalityId: 'engineer',
        containedExec: true,
      } as never),
    );
    expect(seen).toEqual([undefined]);
  });
});
