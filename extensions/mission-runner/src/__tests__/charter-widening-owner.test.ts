import { describe, expect, it } from 'vitest';
import { CHAT, charterDoc, makeService, OWNER, shaOf, yamlOf } from './fixtures';

const base = (over: Record<string, unknown> = {}) =>
  yamlOf(charterDoc({ workspace: { provider: 'e2b' }, ...over }));

describe('charter widening needs the owner', () => {
  it('a chat actor cannot create a mission that grants anything', async () => {
    const { service, storage } = makeService();
    const r = await service.save({
      yaml: base({ grant: { github: { org: 'o', repos: ['r'] } } }),
      actor: CHAT,
    });
    expect(!r.ok && r.code).toBe('widening_requires_owner');
    expect(await storage.exists('/home/.ethos/missions/habit-coach/charter.yaml')).toBe(false);
  });

  it('a chat actor may create a plain level-0 draft', async () => {
    const { service } = makeService();
    expect((await service.save({ yaml: base(), actor: CHAT })).ok).toBe(true);
  });

  it('a chat actor cannot widen: level, mode, spend, repos, new grant keys', async () => {
    const ctx = makeService();
    const { service } = ctx;
    await service.save({
      yaml: base({
        level: 1,
        grant: { github: { org: 'o', repos: ['a'] }, spend: { usd_per_day: 5 } },
      }),
      actor: OWNER,
    });
    const widened: Array<Record<string, unknown>> = [
      { level: 2 },
      { mode: 'yolo' },
      { grant: { github: { org: 'o', repos: ['a'] }, spend: { usd_per_day: 6 } } },
      { grant: { github: { org: 'o', repos: ['a', 'b'] }, spend: { usd_per_day: 5 } } },
      {
        grant: { github: { org: 'o', repos: ['a'] }, spend: { usd_per_day: 5 }, services: ['pg'] },
      },
    ];
    for (const over of widened) {
      const r = await service.save({
        yaml: base({
          level: 1,
          grant: { github: { org: 'o', repos: ['a'] }, spend: { usd_per_day: 5 } },
          ...over,
        }),
        actor: CHAT,
        ...shaOf(ctx),
      });
      expect(!r.ok && r.code, JSON.stringify(over)).toBe('widening_requires_owner');
    }
  });

  it('a chat actor may narrow, and the owner may widen', async () => {
    const { service, store } = makeService();
    await service.save({
      yaml: base({ level: 2, grant: { spend: { usd_per_day: 5 } } }),
      actor: OWNER,
    });
    const narrow = await service.save({
      yaml: base({ level: 1, grant: { spend: { usd_per_day: 2 } } }),
      actor: CHAT,
      expectedCharterSha256: store.getMission('habit-coach')?.charterSha256,
    });
    expect(narrow.ok).toBe(true);
    const wide = await service.save({
      yaml: base({ level: 3, grant: { spend: { usd_per_day: 9 } } }),
      actor: OWNER,
      confirmWiden: true,
    });
    expect(wide.ok).toBe(true);
    expect(store.getMission('habit-coach')?.level).toBe(3);
  });

  it('events record grant_changed, level_changed and mode_changed with the actor', async () => {
    const { service, store } = makeService();
    await service.save({ yaml: base({ level: 1 }), actor: OWNER });
    store.events.length = 0;
    await service.save({
      yaml: base({ level: 2, mode: 'yolo', grant: { spend: { usd_per_day: 3 } } }),
      actor: OWNER,
      confirmWiden: true,
    });
    expect(store.events.map((e) => e.kind).sort()).toEqual([
      'grant_changed',
      'level_changed',
      'mode_changed',
    ]);
    expect(store.events.every((e) => e.actor === 'web:admin')).toBe(true);
    expect(store.getMission('habit-coach')?.grantVersion).toBe(2);
  });

  it('a reassign pauses until the owner confirms', async () => {
    const { service, store, probes } = makeService();
    probes.personalityExists = async () => true;
    await service.save({ yaml: base(), actor: OWNER });
    store.updateMission('habit-coach', { state: 'active' });
    const unconfirmed = await service.save({ yaml: base({ personality: 'writer' }), actor: OWNER });
    expect(!unconfirmed.ok && unconfirmed.code).toBe('reassign_needs_confirmation');
    expect(store.getMission('habit-coach')?.state).toBe('paused');
    expect(store.getMission('habit-coach')?.personalityId).toBe('engineer');
    const byChat = await service.save({
      yaml: base({ personality: 'writer' }),
      actor: CHAT,
      confirmReassign: true,
      ...shaOf({ store }),
    });
    expect(!byChat.ok && byChat.code).toBe('owner_required');
    const ok = await service.save({
      yaml: base({ personality: 'writer' }),
      actor: OWNER,
      confirmReassign: true,
    });
    expect(ok.ok).toBe(true);
    expect(store.getMission('habit-coach')?.personalityId).toBe('writer');
    expect(store.getMission('habit-coach')?.state).toBe('active');
  });

  it('an unknown personality is refused and nothing is written', async () => {
    const { service, storage } = makeService();
    const r = await service.save({ yaml: base({ personality: 'ghost' }), actor: OWNER });
    expect(!r.ok && r.code).toBe('personality_unknown');
    expect(await storage.exists('/home/.ethos/missions/habit-coach/charter.yaml')).toBe(false);
  });
});
