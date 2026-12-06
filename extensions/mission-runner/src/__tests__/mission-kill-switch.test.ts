import { describe, expect, it } from 'vitest';
import { l0Yaml, runnerSetup } from './runner-fixtures';

describe('kill switch', () => {
  it('one switch stops every mission at the next tick, and nothing runs after it', async () => {
    const s = runnerSetup();
    await s.activate(l0Yaml('m1'), 'm1');
    s.addAdopted('m1', 'i1', 'idea');
    await s.runner.tick();
    const wouldBefore = s.store.events.filter((e) => e.payloadJson.includes('"would"')).length;
    expect(wouldBefore).toBeGreaterThan(0);

    s.setConstitution({ missions: { enabled: false } });
    await s.runner.tick();
    expect(s.store.getMission('m1')?.state).toBe('paused');
    s.addAdopted('m1', 'i2', 'another');
    await s.runner.tick();
    const wouldAfter = s.store.events.filter((e) => e.payloadJson.includes('"would"')).length;
    expect(wouldAfter).toBe(wouldBefore);
  });

  it('a constitution with no missions block counts as off', async () => {
    const s = runnerSetup();
    await s.activate(l0Yaml('m1'), 'm1');
    s.setConstitution({});
    await s.runner.tick();
    expect(s.store.getMission('m1')?.pausedReason).toBe('missions_disabled');
  });
});
