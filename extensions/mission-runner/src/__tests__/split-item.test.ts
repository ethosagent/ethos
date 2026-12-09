// Plan D2, splitItem: a failed item diagnosed too big (the `too_big` rule, or the model's `spec` with parts) is
// replaced by up to 3 plan items ranked in its place; the original goes `rejected` with a `decision` (tool
// `item_split`, actor `mission:auto`, `via` `mission_yolo` under YOLO only) and stops blocking its version.
// A version's verify item is never split. Enforcers: `splitItem` (act/split-item.ts), `splitFailedItem` /
// `skippedByMission` (retry-item.ts), `MissionStateMachine.splitByMission`, `retryFailedItems`.

import type { BacklogItem } from '@ethosagent/types';
import { describe, expect, it, vi } from 'vitest';
import type { DiagnoseGoalEvent } from '../act/diagnose-evidence';
import type { DiagnosePort } from '../act/diagnose-model';
import { splitItem, splitPartId } from '../act/split-item';
import { skippedByMission } from '../retry-item';
import { versionVerifyItemId } from '../think/version-plan';
import { OWNER } from './fixtures';
import { type World, type WorldOptions, world } from './question-fixtures';
import { V0 } from './version-fixtures';

type Goals = Map<string, Array<[string, Record<string, unknown>]>>;

const GAPS = ['a fails', 'b fails', 'c fails', 'd fails', 'e fails', 'f fails'];
const TOO_BIG: Array<[string, Record<string, unknown>]> = [
  ['complete_rejected', { score: 0.2, gaps: GAPS }],
  ['review_requested', { reason: 'too many failing checks: 6 of 7' }],
];
const ODD: Array<[string, Record<string, unknown>]> = [
  ['error', { error: 'something odd', code: 'execution_failed' }],
];

async function seeded(
  mode: 'standard' | 'yolo',
  goals: Goals,
  model?: WorldOptions['diagnoseModel'],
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
  for (const [id, rank] of [
    ['p1', 1],
    ['p2', 2],
  ] as const) {
    w.h.store.insertBacklogItem({
      id,
      missionId: 'm1',
      versionId: 'v0',
      sourceKind: 'plan',
      title: id === 'p1' ? 'Streak counter' : 'Badge',
      bodyMd: 'Build it',
      kind: 'other',
      rank,
    });
  }
  return w;
}

const run = (w: World) => w.h.bridge.run(w.h.mission(), w.c);
const fail = (w: World, goalId: string) =>
  w.h.machine.settleBacklogForGoal(goalId, 'failed', { status: 'failed', verificationLevel: null });
const events = (w: World) => w.h.store.listEvents('m1');
const item = (w: World, id: string) => w.h.store.listBacklog('m1').find((i) => i.id === id);
const lastDecision = (w: World, id: string) =>
  events(w)
    .filter((e) => e.kind === 'decision' && e.refId === id)
    .at(-1);

describe('YOLO: a too-big item is split in its place', () => {
  it('replaces p1 with 3 parts ranked between p1 and p2, rejects p1 with an item_split decision', async () => {
    const w = await seeded('yolo', new Map([['goal-1', TOO_BIG]]));
    await run(w);
    expect(item(w, 'p1')?.goalId).toBe('goal-1');
    fail(w, 'goal-1');
    await run(w);
    const ids = [1, 2, 3].map((n) => splitPartId('p1', 'goal-1', n));
    const parts = ids.map((id) => item(w, id));
    expect(parts.map((p) => p?.rank)).toEqual([1.25, 1.5, 1.75]);
    expect(parts.every((p) => p?.sourceKind === 'plan' && p.versionId === 'v0')).toBe(true);
    expect(parts[0]?.bodyMd).toContain('Make these checks pass: a fails; b fails');
    expect(parts[2]?.title).toContain('e fails');
    expect(item(w, 'p1')?.state).toBe('rejected');
    const decision = lastDecision(w, 'p1');
    expect(decision?.actor).toBe('mission:auto');
    expect(JSON.parse(decision?.payloadJson ?? '{}')).toMatchObject({
      decision: 'reject',
      tool: 'item_split',
      via: 'mission_yolo',
      parts: ids,
    });
    const announced = events(w).filter(
      (e) => e.kind === 'backlog_item' && JSON.parse(e.payloadJson).role === 'item_split',
    );
    expect(announced.map((e) => e.refId)).toEqual(ids);
    expect(JSON.parse(announced[0]?.payloadJson ?? '{}')).toMatchObject({
      from: 'p1',
      goal_id: 'goal-1',
    });
    // The split item no longer blocks the version; its parts do.
    expect(skippedByMission(events(w), 'p1')).toBe(true);
    // A second run writes neither the parts nor the split again.
    await run(w);
    expect(
      events(w).filter((e) => e.kind === 'backlog_item' && ids.includes(e.refId ?? '')),
    ).toHaveLength(3);
    expect(
      events(w).filter((e) => e.kind === 'decision' && e.payloadJson.includes('item_split')),
    ).toHaveLength(1);
  });
});

describe('standard mode: a model split is an owner question with the split recommended', () => {
  it('asks, and splits only on the owner yes, with no via', async () => {
    const p: DiagnosePort = {
      diagnose: async () => ({
        answer: {
          cause: 'spec',
          summary: 'the item mixes the counter and its UI',
          fix: 'split it',
          split: [
            { title: 'Counter logic', body: 'Count the streak.' },
            { title: 'Counter UI', body: 'Show the streak.' },
          ],
          action: 'deploy',
        },
        costUsd: 0.01,
      }),
    };
    const w = await seeded('standard', new Map([['goal-1', ODD]]), { port: p });
    w.h.machine.adoptByMission('m1', 'p1', 'mission:auto');
    await run(w);
    fail(w, 'goal-1');
    await run(w);
    expect(item(w, 'p1')?.state).toBe('failed');
    const [q] = w.questions.open('m1');
    expect(q).toMatchObject({ key: 'diagnose:p1:goal-1', recommended: 0 });
    expect(q?.options.map((o) => o.label)).toEqual([
      'Split it into smaller items',
      'Leave it failed',
    ]);
    expect(q?.text).toContain('Recommended: split it into "Counter logic", "Counter UI"');
    expect(
      (await w.questions.decide({ questionId: q?.id ?? '', option: 0, actor: OWNER.id })).ok,
    ).toBe(true);
    await run(w);
    expect(item(w, 'p1')?.state).toBe('rejected');
    const payload = JSON.parse(lastDecision(w, 'p1')?.payloadJson ?? '{}');
    expect(payload).toMatchObject({
      tool: 'item_split',
      parts: [splitPartId('p1', 'goal-1', 1), splitPartId('p1', 'goal-1', 2)],
    });
    expect(payload).not.toHaveProperty('via');
    expect(item(w, splitPartId('p1', 'goal-1', 1))?.title).toBe('Streak counter, Counter logic');
  });
});

describe('a version verify item is never split', () => {
  it('splitItem refuses it and writes nothing', () => {
    const verify: BacklogItem = {
      id: versionVerifyItemId('m1', 'v0', 'a'.repeat(64)),
      missionId: 'm1',
      versionId: 'v0',
      milestoneId: null,
      sourceKind: 'plan',
      sourceRef: 'v0',
      title: 'Verify v0 on main',
      bodyMd: 'verify',
      kind: 'code',
      rank: 9,
      state: 'failed',
      decisionEventId: null,
      goalId: 'goal-9',
      createdAt: '',
      updatedAt: '',
    };
    const deps = {
      store: {
        listBacklog: vi.fn(() => [verify]),
        insertBacklogItem: vi.fn(),
        hasEvent: vi.fn(() => false),
      },
      audit: { append: vi.fn() },
      machine: { splitByMission: vi.fn() },
    };
    const d = {
      goal_id: 'goal-9',
      summary: 's',
      split: [
        { title: 'a', body: 'b' },
        { title: 'c', body: 'd' },
      ],
    };
    expect(splitItem(deps as never, { id: 'm1' }, verify, d, true)).toBe(false);
    expect(deps.store.insertBacklogItem).not.toHaveBeenCalled();
    expect(deps.audit.append).not.toHaveBeenCalled();
    expect(deps.machine.splitByMission).not.toHaveBeenCalled();
  });
});
