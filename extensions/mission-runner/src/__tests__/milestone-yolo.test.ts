// Under YOLO a parked milestone is never a question (`MissionMilestones`, `#yoloParked`): the mission
// tries it again with the findings up to `YOLO_MILESTONE_RETRIES` times (decision
// `milestone_auto_retry`), then sets it aside (decision `milestone_skipped` with the findings, and an
// FYI the owner may override with "Try it again"). A milestone parked in standard mode is decided
// the same way by `start` once YOLO is on.

import { describe, expect, it } from 'vitest';
import { YOLO_MILESTONE_RETRIES } from '../act/milestones';
import { OPEN_CONSTITUTION } from './fixtures';
import { type MilestoneWorld, milestoneWorld } from './milestone-fixtures';

const bad = { touched: ['src/a.ts'], passed: false, findings: ['test x fails'], summaryMd: '' };

async function failTwice(w: MilestoneWorld) {
  const r = await w.milestones.start(w.h.mission(), 'v0');
  if (!r.ok) throw new Error(`start failed: ${r.code}`);
  w.evidence.next = bad;
  await w.milestones.validate(w.h.mission(), r.milestoneId);
  return { id: r.milestoneId, out: await w.milestones.validate(w.h.mission(), r.milestoneId) };
}

const ms0 = (w: MilestoneWorld) => w.h.store.listMilestones('m1', 'v0')[0];
const decisions = (w: MilestoneWorld, code: string) =>
  w.h.store
    .listEvents('m1')
    .filter((e) => e.kind === 'decision' && JSON.parse(e.payloadJson).code === code);
const noQuestion = (w: MilestoneWorld) => {
  expect(w.questions.open('m1')).toEqual([]);
  expect(w.h.store.listEvents('m1').some((e) => e.kind === 'question')).toBe(false);
};

describe('YOLO milestones', () => {
  it('retries a parked milestone with the findings, then sets it aside, never asking', async () => {
    const w = milestoneWorld('yolo');
    for (let i = 1; i <= YOLO_MILESTONE_RETRIES; i++) {
      const { out } = await failTwice(w);
      expect(out).toEqual({ outcome: 'reopened' });
      expect(ms0(w)).toMatchObject({ state: 'pending', attempts: 0 });
      const rows = decisions(w, 'milestone_auto_retry');
      expect(rows).toHaveLength(i);
      expect(rows.at(-1)?.actor).toBe('mission:auto');
      expect(JSON.parse(rows.at(-1)?.payloadJson ?? '{}')).toMatchObject({
        policy: 'yolo.milestone.retry',
        via: 'mission_yolo',
        retry: i,
        findings: [{ kind: 'check', text: 'test x fails' }],
      });
      noQuestion(w);
    }
    // The reopened milestone's first message carries the last findings.
    const before = w.goalCalls.length;
    const { out } = await failTwice(w);
    expect(w.goalCalls[before]?.attempt).toBe(1);
    expect(w.goalCalls[before]?.firstMessage).toContain(JSON.stringify('test x fails'));
    expect(out).toEqual({ outcome: 'parked' });
    expect(ms0(w)?.state).toBe('parked');
    const [skip] = decisions(w, 'milestone_skipped');
    expect(skip?.actor).toBe('mission:auto');
    expect(JSON.parse(skip?.payloadJson ?? '{}')).toMatchObject({
      policy: 'yolo.milestone.skip',
      via: 'mission_yolo',
      retries: YOLO_MILESTONE_RETRIES,
      findings: [{ kind: 'check', text: 'test x fails' }],
    });
    expect(w.questions.recentFyis('m1')[0]?.text).toContain('set it aside');
    noQuestion(w);
    // Later starts are refused past it and do not repeat the skip.
    expect(await w.milestones.start(w.h.mission(), 'v0')).toEqual({ ok: false, code: 'blocked' });
    expect(decisions(w, 'milestone_skipped')).toHaveLength(1);
  });

  it('the owner may still choose "Try it again" on the FYI, and reopen works', async () => {
    const w = milestoneWorld('yolo');
    for (let i = 0; i <= YOLO_MILESTONE_RETRIES; i++) await failTwice(w);
    const fyi = w.questions.recentFyis('m1')[0];
    expect(
      await w.questions.decide({ questionId: fyi?.id ?? '', option: 1, actor: 'web:admin' }),
    ).toMatchObject({ ok: true, kind: 'overridden' });
    expect(w.milestones.reopen(w.h.mission(), ms0(w)?.id ?? '')).toBe(true);
    expect(ms0(w)?.state).toBe('pending');
  });

  it('a milestone parked in standard mode is retried by start once YOLO is on', async () => {
    const w = milestoneWorld('yolo', { allowYolo: false });
    const { out } = await failTwice(w);
    expect(out).toEqual({ outcome: 'parked' });
    expect(w.questions.open('m1')).toHaveLength(1);
    w.constitution.now = OPEN_CONSTITUTION;
    const r = await w.milestones.start(w.h.mission(), 'v0');
    expect(r.ok).toBe(true);
    expect(decisions(w, 'milestone_auto_retry')).toHaveLength(1);
    expect(w.goalCalls.at(-1)?.firstMessage).toContain(JSON.stringify('test x fails'));
  });
});
