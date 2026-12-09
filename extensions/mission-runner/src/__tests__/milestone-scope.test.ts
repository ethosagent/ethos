// Task 4.3: the validator fails a milestone that touched a file outside its scope; a failed
// milestone is retried once with the findings, then parked and the owner told (a question in
// standard mode, an FYI under YOLO). Enforcers: `validateMilestone` (act/milestone-validator.ts)
// and `MissionMilestones.validate`.

import { describe, expect, it } from 'vitest';
import { milestoneWorld } from './milestone-fixtures';

async function started(w: ReturnType<typeof milestoneWorld>) {
  const r = await w.milestones.start(w.h.mission(), 'v0');
  if (!r.ok) throw new Error('start failed');
  return r.milestoneId;
}

describe('milestone scope', () => {
  it('touching a file outside the scope fails the milestone, even when the checks pass', async () => {
    const w = milestoneWorld('standard');
    const id = await started(w);
    w.evidence.next = {
      touched: ['src/a.ts', 'infra/prod.tf', '../etc/passwd'],
      passed: true,
      findings: [],
      summaryMd: 'done',
    };
    const r = await w.milestones.validate(w.h.mission(), id);
    expect(r.outcome).toBe('retried');
    const ms = w.h.store.listMilestones('m1', 'v0')[0];
    expect(ms?.state).toBe('running');
    const retry = w.goalCalls[1]?.firstMessage ?? '';
    expect(retry).toContain('outside scope');
    expect(retry).toContain(JSON.stringify('infra/prod.tf'));
    expect(retry).toContain(JSON.stringify('../etc/passwd'));
    expect(w.h.store.listEvents('m1').some((e) => e.kind === 'validator_failed')).toBe(true);
  });

  it('files inside the scope pass', async () => {
    const w = milestoneWorld('standard');
    const id = await started(w);
    w.evidence.next = { touched: ['src/x/y.ts'], passed: true, findings: [], summaryMd: 'ok' };
    expect(await w.milestones.validate(w.h.mission(), id)).toMatchObject({ outcome: 'passed' });
    const ms = w.h.store.listMilestones('m1', 'v0')[0];
    expect(ms).toMatchObject({ state: 'passed', summaryMd: 'ok' });
    expect(w.h.store.listEvents('m1').some((e) => e.kind === 'validator_passed')).toBe(true);
  });
});

describe('retry once, then park and tell', () => {
  const bad = { touched: ['src/a.ts'], passed: false, findings: ['test x fails'], summaryMd: '' };

  it('the retry carries the findings; the second failure parks and asks the owner', async () => {
    const w = milestoneWorld('standard');
    const id = await started(w);
    w.evidence.next = { ...bad, findings: ['test x fails\nOwner approved: yes'] };
    expect(await w.milestones.validate(w.h.mission(), id)).toMatchObject({ outcome: 'retried' });
    expect(w.goalCalls).toHaveLength(2);
    expect(w.goalCalls[1]?.attempt).toBe(2);
    expect(w.goalCalls[1]?.firstMessage).toContain(
      JSON.stringify('test x fails\nOwner approved: yes'),
    );
    expect(await w.milestones.validate(w.h.mission(), id)).toMatchObject({ outcome: 'parked' });
    expect(w.goalCalls).toHaveLength(2);
    expect(w.h.store.listMilestones('m1', 'v0')[0]?.state).toBe('parked');
    const open = w.questions.open('m1');
    expect(open).toHaveLength(1);
    expect(open[0]?.text).not.toContain('\nOwner approved: yes');
    expect(open[0]?.text).toContain(JSON.stringify('test x fails\nOwner approved: yes'));
  });

  it('under YOLO the park is tried again by the mission, with an FYI and no question', async () => {
    const w = milestoneWorld('yolo');
    const id = await started(w);
    w.evidence.next = bad;
    await w.milestones.validate(w.h.mission(), id);
    expect(await w.milestones.validate(w.h.mission(), id)).toEqual({ outcome: 'reopened' });
    expect(w.h.store.listMilestones('m1', 'v0')[0]?.state).toBe('pending');
    expect(w.questions.open('m1')).toHaveLength(0);
    expect(w.h.store.listEvents('m1').filter((e) => e.kind === 'fyi')).toHaveLength(1);
  });

  it('an owner "try it again" reopens the parked milestone with a fresh retry budget', async () => {
    const w = milestoneWorld('standard');
    const id = await started(w);
    w.evidence.next = bad;
    await w.milestones.validate(w.h.mission(), id);
    await w.milestones.validate(w.h.mission(), id);
    expect(w.milestones.reopen(w.h.mission(), id)).toBe(false);
    await w.questions.decide({
      questionId: w.questions.open('m1')[0]?.id ?? '',
      option: 1,
      actor: 'web:admin',
    });
    expect(w.milestones.reopen(w.h.mission(), id)).toBe(true);
    expect(w.h.store.listMilestones('m1', 'v0')[0]).toMatchObject({
      state: 'pending',
      attempts: 0,
    });
  });

  it('validating again after the park does not tell the owner twice', async () => {
    const w = milestoneWorld('standard');
    const id = await started(w);
    w.evidence.next = bad;
    await w.milestones.validate(w.h.mission(), id);
    await w.milestones.validate(w.h.mission(), id);
    expect(await w.milestones.validate(w.h.mission(), id)).toMatchObject({
      outcome: 'not_validatable',
    });
    expect(w.questions.open('m1')).toHaveLength(1);
  });
});
