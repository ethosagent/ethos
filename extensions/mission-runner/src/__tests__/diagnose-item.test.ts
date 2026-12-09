// Plan D1 through the bridge: a failed item is diagnosed BEFORE anything retries it, never a blind retry; the
// diagnosis decides (retry with "## Previous attempt" in the brief, an Ethos-bug park with a loud alert, or a
// block with the fix); at most `DIAGNOSIS_CAP` diagnoses per item; in standard mode the action is an owner
// question with the action recommended. Enforcers: `retryFailedItems` (act/retry-failed.ts), `writeDiagnosis` /
// `tellDiagnosis` (act/diagnose-item.ts), `MissionStateMachine.parkByMission` (`parkFailedItem`, retry-item.ts),
// `BlockedTracker` (`ethos_bug_suspected`, `diagnosis_blocked`, `diagnosis_exhausted`).

import { describe, expect, it } from 'vitest';
import type { DiagnoseGoalEvent } from '../act/diagnose-evidence';
import { BlockedTracker, openBlockedAll } from '../tell/blocked';
import type { QuestionDelivery } from '../tell/questions';
import { OWNER } from './fixtures';
import { type World, world } from './question-fixtures';
import { V0 } from './version-fixtures';

type Goals = Map<string, Array<[string, Record<string, unknown>]>>;

async function seeded(mode: 'standard' | 'yolo', goals: Goals, sent: QuestionDelivery[] = []) {
  const w = world(mode, {
    versions: [V0],
    diagnoseReads: {
      goal: (id) => (goals.has(id) ? { status: 'failed' } : null),
      events: (id): DiagnoseGoalEvent[] =>
        (goals.get(id) ?? []).map(([eventType, payload], i) => ({
          eventType,
          payload,
          createdAt: i,
        })),
    },
    deliver: async (_m, card) => {
      sent.push(card);
    },
  });
  expect(await w.versions.advance(w.h.mission(), w.c)).toEqual({ locked: 'v0' });
  w.h.store.insertBacklogItem({
    id: 'p1',
    missionId: 'm1',
    versionId: 'v0',
    sourceKind: 'plan',
    title: 'Streak counter',
    bodyMd: 'Build it',
    kind: 'other',
    rank: 1,
  });
  return w;
}

const run = (w: World) => w.h.bridge.run(w.h.mission(), w.c);
const fail = (w: World, goalId: string) =>
  w.h.machine.settleBacklogForGoal(goalId, 'failed', { status: 'failed', verificationLevel: null });
const stateOf = (w: World) => w.h.store.listBacklog('m1').find((i) => i.id === 'p1')?.state;
const events = (w: World) => w.h.store.listEvents('m1');
const diagnoses = (w: World) => events(w).filter((e) => e.kind === 'item_diagnosed');
const retries = (w: World) =>
  events(w).filter((e) => e.kind === 'decision' && e.payloadJson.includes('"retry"'));
const observe = (w: World) => {
  new BlockedTracker({ store: w.h.view, audit: w.h.audit }).observe(w.h.mission(), w.c, {});
  return openBlockedAll(events(w));
};

const CHECK_FAILED: Array<[string, Record<string, unknown>]> = [
  ['complete_rejected', { score: 0.5, gaps: ['streak test: expected 3, got 2'] }],
];
const STREAM: Array<[string, Record<string, unknown>]> = [
  ['error', { error: 'Codex Responses API stream error: no detail', code: 'llm_error' }],
];
const TAMPER: Array<[string, Record<string, unknown>]> = [
  [
    'review_requested',
    { reason: 'test_infra_changed: test infra changed: tests/a.test.ts (tests/**)' },
  ],
];

describe('YOLO: diagnosed before any retry', () => {
  it('writes item_diagnosed first, then retries with the diagnosis in the next brief', async () => {
    const w = await seeded('yolo', new Map([['goal-1', CHECK_FAILED]]));
    await run(w);
    fail(w, 'goal-1');
    const ran = await run(w);
    expect(ran.goals.map((g) => g.itemId)).toEqual(['p1']);
    const all = events(w);
    const diag = all.findIndex((e) => e.kind === 'item_diagnosed');
    const retry = all.findIndex((e) => e.kind === 'decision' && e.payloadJson.includes('"retry"'));
    expect(diag).toBeGreaterThan(-1);
    expect(diag).toBeLessThan(retry);
    const row = all[diag];
    expect(row).toMatchObject({ actor: 'mission:auto', refId: 'diagnose:p1:goal-1' });
    expect(JSON.parse(row?.payloadJson ?? '{}')).toMatchObject({
      item_id: 'p1',
      goal_id: 'goal-1',
      cause: 'agent_code',
      rule: 'failing_checks',
      evidence_excerpt: 'streak test: expected 3, got 2',
      action: 'retry',
      fix: 'make the failing checks pass: streak test: expected 3, got 2',
      ethos_bug: false,
      via: 'mission_yolo',
    });
    expect(w.goals.calls.at(-1)?.bodyMd).toContain(
      'Previous attempt failed because its checks still failed when its attempts ran out. Do: make the failing checks pass',
    );
  });

  it('an auth item whose failing check prints 401 Unauthorized is retried as failing checks (finding 3)', async () => {
    const gap = 'login rejects a bad token: expected 200, got 401 Unauthorized';
    const w = await seeded(
      'yolo',
      new Map([['goal-1', [['complete_rejected', { score: 0.5, gaps: [gap] }]]]]),
    );
    await run(w);
    fail(w, 'goal-1');
    expect((await run(w)).goals.map((g) => g.itemId)).toEqual(['p1']);
    expect(JSON.parse(diagnoses(w)[0]?.payloadJson ?? '{}')).toMatchObject({
      rule: 'failing_checks',
      action: 'retry',
    });
  });

  it("a seed block after the mission's own failed goal is retried uncounted, never handed to the owner (finding 7)", async () => {
    const w = await seeded('yolo', new Map([['goal-1', []]]));
    await run(w);
    // An earlier goal of this mission failed in the folder (its leftovers are what the seed found).
    w.h.audit.append({
      missionId: 'm1',
      kind: 'goal',
      actor: 'system',
      refStore: 'missions',
      refId: 'goal-0',
      payload: { code: 'goal_ended', item_id: 'p0', goal_id: 'goal-0', status: 'failed' },
    });
    w.h.machine.settleBacklogForGoal('goal-1', 'failed', {
      status: 'failed',
      verificationLevel: null,
      extra: { error: 'mission_seed_failed: seed_folder_diverged: src/auth/session.ts' },
    });
    expect((await run(w)).goals.map((g) => g.itemId)).toEqual(['p1']);
    const [d] = diagnoses(w);
    expect(JSON.parse(d?.payloadJson ?? '{}')).toMatchObject({
      rule: 'seed_own_leftovers',
      action: 'retry',
      counted: false,
    });
    expect(observe(w).map((r) => r.code)).not.toContain('diagnosis_blocked');
  });

  it('a seed block with no failed goal of the mission behind it stays the folder fix', async () => {
    const w = await seeded('yolo', new Map([['goal-1', []]]));
    await run(w);
    w.h.machine.settleBacklogForGoal('goal-1', 'failed', {
      status: 'failed',
      verificationLevel: null,
      extra: { error: 'mission_seed_failed: seed_folder_diverged: notes.txt' },
    });
    expect((await run(w)).goals).toEqual([]);
    expect(JSON.parse(diagnoses(w)[0]?.payloadJson ?? '{}')).toMatchObject({
      rule: 'seed_blocked',
      action: 'block',
    });
  });

  it('never retries blindly: an unknown failure blocks with the evidence and the goal link', async () => {
    const w = await seeded(
      'yolo',
      new Map([['goal-1', [['error', { error: 'something odd', code: 'execution_failed' }]]]]),
    );
    await run(w);
    fail(w, 'goal-1');
    expect((await run(w)).goals).toEqual([]);
    await run(w);
    expect(stateOf(w)).toBe('failed');
    expect(retries(w)).toEqual([]);
    expect(diagnoses(w)).toHaveLength(1);
    const open = observe(w).find((r) => r.code === 'diagnosis_blocked');
    expect(open?.sentence).toBe(
      'Streak counter stopped because no rule matched what the goal recorded. Goal: /goals/goal-1. Evidence: something odd.',
    );
    expect(open?.fix).toContain('`ethos missions idea m1 p1 retry`');
  });

  it('parks an Ethos bug, alerts at once (an FYI, never a question) and opens ethos_bug_suspected', async () => {
    const sent: QuestionDelivery[] = [];
    const w = await seeded('yolo', new Map([['goal-1', STREAM]]), sent);
    await run(w);
    fail(w, 'goal-1');
    expect((await run(w)).goals).toEqual([]);
    expect(stateOf(w)).toBe('parked');
    const park = events(w)
      .filter((e) => e.kind === 'decision' && e.refId === 'p1')
      .at(-1);
    expect(JSON.parse(park?.payloadJson ?? '{}')).toMatchObject({
      decision: 'park',
      tool: 'ethos_bug',
      reason_code: 'ethos_bug',
    });
    expect(events(w).some((e) => e.kind === 'question')).toBe(false);
    expect(sent.map((c) => c.kind)).toEqual(['fyi']);
    expect(sent[0]?.text).toContain('This looks like an Ethos bug:');
    const open = observe(w).find((r) => r.code === 'ethos_bug_suspected');
    expect(open?.sentence).toBe(
      'This looks like an Ethos bug: the model provider\'s stream failed ("Codex Responses API stream error: no detail"). Goal: /goals/goal-1. Evidence: Codex Responses API stream error: no detail. Report it, then Retry.',
    );
    expect(open?.fix).toContain('file the evidence; Retry item when fixed');
    // The owner's Retry is the way out of the park.
    w.h.machine.decideIdea('m1', 'p1', 'retry', OWNER.id);
    expect(stateOf(w)).toBe('adopted');
    expect(observe(w).some((r) => r.code === 'ethos_bug_suspected')).toBe(false);
  });

  it('a mission actor cannot retry an Ethos-bug park', async () => {
    const w = await seeded('yolo', new Map([['goal-1', STREAM]]));
    await run(w);
    fail(w, 'goal-1');
    await run(w);
    expect(() => w.h.machine.retryByMission('m1', 'p1', 'mission:auto', 'x')).toThrow(
      /illegal_transition/,
    );
  });

  it('a tamper that repeats on the next attempt is classified and blocked, not retried again', async () => {
    const w = await seeded(
      'yolo',
      new Map([
        ['goal-1', TAMPER],
        ['goal-2', TAMPER],
      ]),
    );
    await run(w);
    fail(w, 'goal-1');
    expect((await run(w)).goals.map((g) => g.itemId)).toEqual(['p1']);
    expect(w.goals.calls.at(-1)?.bodyMd).toContain(
      'Do: do not edit the locked files: tests/a.test.ts.',
    );
    fail(w, 'goal-2');
    expect((await run(w)).goals).toEqual([]);
    expect(stateOf(w)).toBe('failed');
    expect(retries(w)).toHaveLength(1);
    expect(JSON.parse(diagnoses(w).at(-1)?.payloadJson ?? '{}')).toMatchObject({
      rule: 'locked_file_changed_again',
      action: 'block',
    });
  });
});

describe('standard mode: the diagnosis is an owner question', () => {
  it("asks with the action recommended and retries only on the owner's yes", async () => {
    const w = await seeded('standard', new Map([['goal-1', CHECK_FAILED]]));
    await run(w);
    fail(w, 'goal-1');
    await run(w);
    expect(stateOf(w)).toBe('failed');
    expect(diagnoses(w)).toHaveLength(1);
    expect(JSON.parse(diagnoses(w)[0]?.payloadJson ?? '{}')).not.toHaveProperty('via');
    const [q] = w.questions.open('m1');
    expect(q).toMatchObject({ key: 'diagnose:p1:goal-1', recommended: 0 });
    expect(q?.options.map((o) => o.label)).toEqual(['Retry with the fix', 'Leave it failed']);
    await run(w);
    expect(stateOf(w)).toBe('failed');
    const r = await w.questions.decide({ questionId: q?.id ?? '', option: 0, actor: OWNER.id });
    expect(r.ok).toBe(true);
    expect((await run(w)).goals.map((g) => g.itemId)).toEqual(['p1']);
    expect(retries(w).at(-1)?.actor).toBe('mission:m1');
  });

  it('caps diagnoses at 3 per item, then shows diagnosis_exhausted', async () => {
    const goals: Goals = new Map(
      ['goal-1', 'goal-2', 'goal-3', 'goal-4'].map((g) => [g, CHECK_FAILED]),
    );
    const w = await seeded('standard', goals);
    await run(w);
    for (const n of [1, 2, 3, 4]) {
      fail(w, `goal-${n}`);
      await run(w);
      if (n < 4) {
        w.h.machine.decideIdea('m1', 'p1', 'retry', OWNER.id);
        await run(w);
      }
    }
    expect(diagnoses(w)).toHaveLength(3);
    expect(stateOf(w)).toBe('failed');
    const open = observe(w).find((r) => r.code === 'diagnosis_exhausted');
    expect(open?.sentence).toBe(
      'Streak counter failed again after 3 diagnoses, so the mission stopped trying it.',
    );
  });
});
