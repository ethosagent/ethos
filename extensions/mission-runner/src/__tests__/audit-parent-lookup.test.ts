import { describe, expect, it } from 'vitest';
import { makeService } from './fixtures';

describe('MissionAudit parent check', () => {
  it('uses a point lookup, not the whole timeline', () => {
    const { audit, store } = makeService();
    store.insertMission({
      id: 'm1',
      personalityId: 'p',
      title: 't',
      charterPath: 'x',
      charterSha256: 'a',
      level: 0,
      mode: 'standard',
      traceId: 'tr',
    });
    const a = audit.append({ missionId: 'm1', kind: 'fyi', actor: 'system', payload: {} });
    store.listEvents = () => {
      throw new Error('full timeline scan');
    };
    const b = audit.append({
      missionId: 'm1',
      kind: 'fyi',
      actor: 'system',
      payload: {},
      parentId: a.id,
    });
    expect(b.parentId).toBe(a.id);
    expect(() =>
      audit.append({
        missionId: 'm1',
        kind: 'fyi',
        actor: 'system',
        payload: {},
        parentId: 'nope',
      }),
    ).toThrow('parent_not_in_mission');
  });

  it('refuses a parent that belongs to another mission', () => {
    const { audit, store } = makeService();
    for (const id of ['m1', 'm2']) {
      store.insertMission({
        id,
        personalityId: 'p',
        title: 't',
        charterPath: 'x',
        charterSha256: 'a',
        level: 0,
        mode: 'standard',
        traceId: `tr-${id}`,
      });
    }
    const a = audit.append({ missionId: 'm1', kind: 'fyi', actor: 'system', payload: {} });
    expect(() =>
      audit.append({ missionId: 'm2', kind: 'fyi', actor: 'system', payload: {}, parentId: a.id }),
    ).toThrow('parent_not_in_mission');
  });
});
