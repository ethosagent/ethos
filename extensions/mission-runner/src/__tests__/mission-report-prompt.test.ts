import { describe, expect, it } from 'vitest';
import { type MissionReportFacts, missionReportIsEmpty, renderMissionFacts } from '../tell/facts';
import { reporterSetup } from './reporter-fixtures';

const facts = (over: Partial<MissionReportFacts> = {}): MissionReportFacts => ({
  missionId: 'm1',
  title: 'Habit Coach',
  state: 'active',
  since: '2026-12-01T00:00:00.000Z',
  until: '2026-12-02T08:31:00.000Z',
  shipped: [],
  stateChanges: [],
  questions: [],
  milestones: [],
  breakerTrips: [],
  spendUsd: 0,
  inProgress: [],
  next: [],
  ...over,
});

describe('Tell: the report turn (D19)', () => {
  it('hands the turn the facts as its only input: no system text, the owner private audience, the owning personality', async () => {
    const s = await reporterSetup();
    s.at(0, '08:31');
    await s.reporter.maybeReport(s.row(), s.charter);
    expect(s.turns).toHaveLength(1);
    const input = s.turns[0];
    expect(Object.keys(input ?? {}).sort()).toEqual([
      'personalityId',
      'roomAudience',
      'sessionKey',
      'text',
      'userId',
    ]);
    expect(input?.roomAudience).toBe('private');
    expect(input?.personalityId).toBe('engineer');
    expect(input?.userId).toBe('mission:m1');
    // The facts are the first (and only) user message, rendered by renderMissionFacts.
    expect(input?.text).toContain('Habit Coach');
    expect(input?.text).toContain('active');
  });

  it('drains the turn to exhaustion, past its done event', async () => {
    const s = await reporterSetup({
      events: () => [
        { type: 'text_delta', text: 'Hello ' },
        { type: 'done', text: 'Hello owner' },
        { type: 'usage' },
      ],
    });
    s.at(0, '08:31');
    await s.reporter.maybeReport(s.row(), s.charter);
    expect(s.drained.count).toBe(1);
    expect(s.reports()[0]?.bodyMd).toBe('Hello owner');
  });

  it('renders facts deterministically, with no clock or random input', () => {
    const f = facts({ shipped: ['Opened PR 1'], questions: ['Which domain?'], spendUsd: 1.5 });
    expect(renderMissionFacts(f)).toBe(renderMissionFacts(structuredClone(f)));
    const text = renderMissionFacts(f);
    expect(text).toContain('Opened PR 1');
    expect(text).toContain('Which domain?');
    expect(text).toContain('$1.50');
  });

  it('missionReportIsEmpty: only shipped, state changes, questions, milestones or breaker trips make a report', () => {
    expect(missionReportIsEmpty(facts())).toBe(true);
    expect(missionReportIsEmpty(facts({ spendUsd: 3, next: ['x'], inProgress: ['y'] }))).toBe(true);
    for (const over of [
      { shipped: ['a'] },
      { stateChanges: ['paused'] },
      { questions: ['q'] },
      { milestones: ['m'] },
      { breakerTrips: ['b'] },
    ] as Array<Partial<MissionReportFacts>>) {
      expect(missionReportIsEmpty(facts(over)), JSON.stringify(over)).toBe(false);
    }
  });

  it('collects each fact kind from the audit trail, and ignores its own report events', async () => {
    const s = await reporterSetup();
    s.at(0, '08:00');
    s.shipped('Opened PR 1');
    s.audit.append({
      missionId: 'm1',
      kind: 'question',
      actor: 'mission:m1',
      payload: { title: 'Which domain?' },
    });
    s.audit.append({
      missionId: 'm1',
      kind: 'milestone',
      actor: 'mission:m1',
      payload: { title: 'v0 live' },
    });
    s.audit.append({
      missionId: 'm1',
      kind: 'breaker',
      actor: 'system',
      payload: { title: 'deploys tripped' },
    });
    s.audit.append({ missionId: 'm1', kind: 'fyi', actor: 'system', payload: { title: 'noise' } });
    s.at(0, '08:31');
    await s.reporter.maybeReport(s.row(), s.charter);
    const text = s.turns[0]?.text ?? '';
    for (const expected of ['Opened PR 1', 'Which domain?', 'v0 live', 'deploys tripped']) {
      expect(text).toContain(expected);
    }
    expect(text).not.toContain('noise');
    expect(s.reports()[0]?.factsJson).toContain('Opened PR 1');
  });
});
