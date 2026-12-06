import { describe, expect, it } from 'vitest';
import { nameMission } from '../tell/status';
import { charterDoc, OWNER, yamlOf } from './fixtures';
import { reporterSetup } from './reporter-fixtures';

// U13: two missions on one personality are named in what the owner reads. Enforcer: `nameMission`,
// applied by `MissionReporter` (`#runTurn`) to every report body, so a `local` delivery (the chat)
// and an external send carry the title.
describe('a report names its mission', () => {
  it('nameMission leads with the title unless the body already has it', () => {
    expect(nameMission('Pet Tracker', 'All quiet.')).toBe('Pet Tracker\n\nAll quiet.');
    expect(nameMission('Pet Tracker', 'Pet Tracker is on track.')).toBe('Pet Tracker is on track.');
  });

  it('two missions on one personality: each local report names its own title', async () => {
    const s = await reporterSetup({ channel: 'local', notify: 'none' });
    const second = await s.service.save({
      yaml: yamlOf(
        charterDoc({
          id: 'm2',
          title: 'Pet Tracker',
          level: 0,
          cadence: { report: '08:30', timezone: 'UTC' },
          delivery: { owner_channel: 'local' },
        }),
      ),
      actor: OWNER,
    });
    expect(second.ok).toBe(true);
    const m2 = s.store.getMission('m2');
    if (m2 === null) throw new Error('missing m2');
    s.machine.transition(
      'm2',
      { state: 'active', expectedCharterSha256: m2.charterSha256 },
      OWNER.id,
    );
    s.at(0, '08:00');
    s.shipped('first thing');
    s.audit.append({
      missionId: 'm2',
      kind: 'action',
      actor: 'mission:m2',
      payload: { title: 'second thing' },
    });
    s.at(0, '08:31');
    const charter = {
      cadence: { report: '08:30', timezone: 'UTC' },
      delivery: { owner_channel: 'local' },
    };
    await s.reporter.maybeReport(s.row(), charter);
    await s.reporter.maybeReport(s.store.getMission('m2') ?? m2, charter);
    expect(s.errors).toEqual([]);
    const one = s.view.listReports('m1')[0];
    const two = s.view.listReports('m2')[0];
    expect(one).toMatchObject({ state: 'sent', deliveryRef: 'local' });
    expect(one?.bodyMd?.startsWith('Habit Coach')).toBe(true);
    expect(two).toMatchObject({ state: 'sent', deliveryRef: 'local' });
    expect(two?.bodyMd?.startsWith('Pet Tracker')).toBe(true);
  });
});
