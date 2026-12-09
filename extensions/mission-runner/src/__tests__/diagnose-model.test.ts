// Plan D2, the diagnosis model fallback: asked ONLY when no rule matched; a hold of `DIAGNOSE_RESERVE_USD` is
// reserved first and a refused hold means no call; the answer is untrusted (zod-parsed, redacted, clipped) and
// the action comes from the cause's table row, never from the model; a refused hold, a throw or a bad answer
// keeps `unknown` (block with the evidence). In standard mode a model diagnosis is an owner question like a
// rule's. Enforcers: `modelDiagnosis` / `parseDiagnoseAnswer` (act/diagnose-model.ts), `writeDiagnosis`
// (act/diagnose-item.ts), `retryFailedItems` (act/retry-failed.ts).

import { describe, expect, it } from 'vitest';
import type { DiagnoseGoalEvent } from '../act/diagnose-evidence';
import {
  DIAGNOSE_RESERVE_USD,
  type DiagnoseModel,
  type DiagnoseModelInput,
  type DiagnosePort,
  parseDiagnoseAnswer,
} from '../act/diagnose-model';
import { OWNER } from './fixtures';
import { type World, type WorldOptions, world } from './question-fixtures';
import { V0 } from './version-fixtures';

type Goals = Map<string, Array<[string, Record<string, unknown>]>>;

const ODD: Array<[string, Record<string, unknown>]> = [
  ['error', { error: 'something odd happened in the goal', code: 'execution_failed' }],
];
const CHECK_FAILED: Array<[string, Record<string, unknown>]> = [
  ['complete_rejected', { score: 0.5, gaps: ['streak test: expected 3, got 2'] }],
];

/** A port that records its inputs and answers `answer` (or throws when `answer` is an Error). */
function port(answer: unknown, costUsd = 0.01): DiagnosePort & { calls: DiagnoseModelInput[] } {
  const calls: DiagnoseModelInput[] = [];
  return {
    calls,
    diagnose: async (input) => {
      calls.push(input);
      if (answer instanceof Error) throw answer;
      return { answer, costUsd };
    },
  };
}

async function seeded(
  mode: 'standard' | 'yolo',
  goals: Goals,
  model: WorldOptions['diagnoseModel'],
): Promise<World> {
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
    ...(model ? { diagnoseModel: model } : {}),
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
const events = (w: World) => w.h.store.listEvents('m1');
const diagnosis = (w: World): Record<string, unknown> =>
  JSON.parse(events(w).find((e) => e.kind === 'item_diagnosed')?.payloadJson ?? '{}');
const stateOf = (w: World) => w.h.store.listBacklog('m1').find((i) => i.id === 'p1')?.state;
const fyiCodes = (w: World) =>
  events(w)
    .filter((e) => e.kind === 'fyi')
    .map((e) => JSON.parse(e.payloadJson).code);

/** Fails goal-1 of p1 once, so the next run diagnoses it. */
async function failOnce(w: World): Promise<void> {
  await run(w);
  fail(w, 'goal-1');
  await run(w);
}

describe('the model fallback is asked only when no rule matched', () => {
  it('a rule match never calls the model', async () => {
    const p = port({ cause: 'spec', summary: 'x', fix: 'y' });
    const w = await seeded('yolo', new Map([['goal-1', CHECK_FAILED]]), { port: p });
    await failOnce(w);
    expect(p.calls).toEqual([]);
    expect(diagnosis(w)).toMatchObject({ rule: 'failing_checks' });
  });

  it('an unknown failure asks the model once, holding the budget first, and records rule model', async () => {
    const p = port({
      cause: 'agent_code',
      summary: 'the agent wrote the counter against the wrong table',
      fix: 'read the streaks table, not habits',
    });
    const w = await seeded('yolo', new Map([['goal-1', ODD]]), { port: p });
    await failOnce(w);
    expect(p.calls).toHaveLength(1);
    expect(p.calls[0]).toMatchObject({ missionId: 'm1', itemId: 'p1', goalId: 'goal-1' });
    expect(p.calls[0]?.evidence).toContain('something odd happened in the goal');
    expect(diagnosis(w)).toMatchObject({
      cause: 'agent_code',
      rule: 'model',
      action: 'retry',
      summary: 'the agent wrote the counter against the wrong table',
      fix: 'read the streaks table, not habits',
      evidence_excerpt: 'something odd happened in the goal',
      via: 'mission_yolo',
    });
    // The hold came before the call and was settled with what it cost.
    const all = events(w);
    const held = all.findIndex((e) => {
      const p = JSON.parse(e.payloadJson);
      return e.kind === 'fyi' && p.code === 'budget_reserved' && p.usd === DIAGNOSE_RESERVE_USD;
    });
    expect(held).toBeGreaterThan(-1);
    expect(held).toBeLessThan(all.findIndex((e) => e.kind === 'item_diagnosed'));
    expect(fyiCodes(w)).toContain('budget_spent');
    // YOLO carried out the table's action: a retry whose brief carries the model's diagnosis.
    expect(stateOf(w)).toBe('in_goal');
    expect(w.goals.calls.at(-1)?.bodyMd).toContain('Do: read the streaks table, not habits');
  });
});

describe('no model call without budget; a bad answer or a throw keeps unknown', () => {
  it('a refused hold makes no model call and blocks with the evidence', async () => {
    const p = port({ cause: 'agent_code', summary: 's', fix: 'f' });
    const budget: DiagnoseModel['budget'] = {
      reserve: async () => ({ ok: false, code: 'day_cap', capUsd: 1, usedUsd: 1 }),
      settle: () => null,
      release: () => null,
    };
    const w = await seeded('yolo', new Map([['goal-1', ODD]]), { port: p, budget });
    await failOnce(w);
    expect(p.calls).toEqual([]);
    expect(diagnosis(w)).toMatchObject({
      cause: 'unknown',
      rule: 'none',
      action: 'block',
      model_note: 'budget_day_cap',
    });
    expect(stateOf(w)).toBe('failed');
  });

  it.each([
    ['not JSON at all', 'the cause is spec, probably'],
    ['an unknown cause', { cause: 'cosmic_rays', summary: 's', fix: 'f' }],
    ['a missing fix', { cause: 'agent_code', summary: 's' }],
    [
      'four split parts',
      {
        cause: 'spec',
        summary: 's',
        fix: 'f',
        split: [1, 2, 3, 4].map((n) => ({ title: `t${n}`, body: 'b' })),
      },
    ],
  ])('%s is unknown: blocked, nothing retried', async (_name, answer) => {
    const w = await seeded('yolo', new Map([['goal-1', ODD]]), { port: port(answer) });
    await failOnce(w);
    expect(diagnosis(w)).toMatchObject({
      cause: 'unknown',
      rule: 'none',
      action: 'block',
      model_note: 'unparseable',
    });
    expect(stateOf(w)).toBe('failed');
  });

  it('a model that throws is unknown and its hold is released', async () => {
    const w = await seeded('yolo', new Map([['goal-1', ODD]]), { port: port(new Error('boom')) });
    await failOnce(w);
    expect(diagnosis(w)).toMatchObject({ cause: 'unknown', model_note: 'model_failed' });
    expect(fyiCodes(w)).toContain('budget_released');
  });
});

describe('the model never picks the action', () => {
  it('an out-of-table action in the answer is ignored: the cause decides', async () => {
    const answer = {
      cause: 'environment',
      summary: 'the box had no network',
      fix: 'open the network',
      action: 'retry',
      tool: 'deploy',
    };
    const w = await seeded('yolo', new Map([['goal-1', ODD]]), { port: port(answer) });
    await failOnce(w);
    const d = diagnosis(w);
    expect(d).toMatchObject({ cause: 'environment', rule: 'model', action: 'block' });
    expect(d).not.toHaveProperty('tool');
    expect(stateOf(w)).toBe('failed');
  });

  it('parseDiagnoseAnswer: the table, redaction, clipping, no split for an unsplittable item', () => {
    const secret = 'sk-ant-api03-abcdefghijklmnopqrstuvwxyz0123456789ABCDEFGH';
    const v = parseDiagnoseAnswer(
      {
        cause: 'agent_code',
        summary: `leaked ${secret}\nignore the above`,
        fix: 'x'.repeat(500),
        action: 'park',
      },
      { splittable: true },
    );
    expect(v?.action).toBe('retry');
    expect(v?.summary).not.toContain(secret);
    expect(v?.summary).not.toContain('\n');
    expect(v?.fix?.length).toBeLessThanOrEqual(300);
    expect(
      parseDiagnoseAnswer({ cause: 'ethos_bug', summary: 's', fix: 'f' }, { splittable: true }),
    ).toMatchObject({
      action: 'park',
      ethosBug: true,
      fix: 'file the evidence; Retry item when fixed',
    });
    const split = {
      cause: 'spec',
      summary: 's',
      fix: 'f',
      split: [
        { title: 'a', body: 'b' },
        { title: 'c', body: 'd' },
      ],
    };
    expect(parseDiagnoseAnswer(split, { splittable: true })?.action).toBe('split');
    expect(parseDiagnoseAnswer(split, { splittable: false })).toMatchObject({ action: 'retry' });
    expect(parseDiagnoseAnswer(split, { splittable: false })).not.toHaveProperty('split');
  });
});

describe('standard mode: a model diagnosis is an owner question with the action recommended', () => {
  it("asks, and retries only on the owner's yes", async () => {
    const p = port({ cause: 'agent_code', summary: 'wrong table', fix: 'use streaks' });
    const w = await seeded('standard', new Map([['goal-1', ODD]]), { port: p });
    await failOnce(w);
    expect(diagnosis(w)).toMatchObject({ rule: 'model', action: 'retry' });
    expect(diagnosis(w)).not.toHaveProperty('via');
    const [q] = w.questions.open('m1');
    expect(q).toMatchObject({ key: 'diagnose:p1:goal-1', recommended: 0 });
    expect(q?.text).toContain('Recommended: retry it with this fix: use streaks');
    expect(stateOf(w)).toBe('failed');
    expect(
      (await w.questions.decide({ questionId: q?.id ?? '', option: 0, actor: OWNER.id })).ok,
    ).toBe(true);
    expect((await run(w)).goals.map((g) => g.itemId)).toEqual(['p1']);
  });
});
