import { describe, expect, it } from 'vitest';
import { CHAT, charterDoc, makeService, OWNER, yamlOf } from './fixtures';

const base = (over: Record<string, unknown> = {}) =>
  yamlOf(charterDoc({ workspace: { provider: 'e2b' }, ...over }));

const FILE = '/home/.ethos/missions/habit-coach/charter.yaml';

// D16: an owner save that widens an existing mission needs `confirmWiden: true`; the refusal and the
// success both carry the diff. Enforcer: `MissionCharterService.save` (`widening_needs_confirmation`).
describe('widening an existing mission needs the owner to confirm, with the diff', () => {
  it('refuses without confirmWiden, names the diff, and writes nothing', async () => {
    const { service, storage } = makeService();
    await service.save({ yaml: base({ level: 1 }), actor: OWNER });
    const before = await storage.read(FILE);
    const r = await service.save({
      yaml: base({ level: 2, grant: { spend: { usd_per_day: 5 } } }),
      actor: OWNER,
    });
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.code).toBe('widening_needs_confirmation');
    expect(r.diff?.widens).toEqual(['level 1 -> 2', 'grant.spend']);
    expect(r.diff?.rows).toEqual([
      {
        label: 'What it may do',
        before: 'Opens pull requests',
        after: 'Merges when checks are green',
      },
      { label: 'Spend per day', before: 'none', after: '$5 a day' },
    ]);
    expect(r.diff?.stillAsks).toContain('payment');
    expect(await storage.read(FILE)).toBe(before);
  });

  it('saves with confirmWiden and returns the diff', async () => {
    const { service, store } = makeService();
    await service.save({ yaml: base({ level: 1 }), actor: OWNER });
    const r = await service.save({ yaml: base({ level: 2 }), actor: OWNER, confirmWiden: true });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.diff.widens).toEqual(['level 1 -> 2']);
    expect(store.getMission('habit-coach')?.level).toBe(2);
  });

  it('a narrowing needs no confirm', async () => {
    const { service } = makeService();
    await service.save({ yaml: base({ level: 2 }), actor: OWNER });
    const r = await service.save({ yaml: base({ level: 1 }), actor: OWNER });
    expect(r.ok).toBe(true);
    expect(r.ok && r.diff.widens).toEqual([]);
  });

  it('a new draft needs no confirm: it does not tick until the owner activates it', async () => {
    const { service } = makeService();
    const r = await service.save({ yaml: base({ level: 1 }), actor: OWNER });
    expect(r.ok).toBe(true);
  });

  it('confirmWiden does not let a chat actor widen', async () => {
    const { service, store } = makeService();
    await service.save({ yaml: base({ level: 1 }), actor: OWNER });
    const r = await service.save({
      yaml: base({ level: 2 }),
      actor: CHAT,
      confirmWiden: true,
      expectedCharterSha256: store.getMission('habit-coach')?.charterSha256,
    });
    expect(!r.ok && r.code).toBe('widening_requires_owner');
  });
});

// G-MSN-WSNET (review L2): `workspace.network: none` -> open (or absent, which reads as open) loosens the box,
// so the owner confirms it with the diff. Enforcer: `describeWidening` (charter.ts).
describe('loosening workspace.network needs the owner to confirm', () => {
  const docker = (network?: 'none' | 'open') =>
    base({ workspace: { provider: 'docker', ...(network ? { network } : {}) } });

  it.each([
    ['open', 'none -> open'],
    [undefined, 'none -> absent'],
  ] as const)('%s (%s) is a widening and is refused without confirmWiden', async (to, _label) => {
    const { service } = makeService();
    await service.save({ yaml: docker('none'), actor: OWNER });
    const r = await service.save({ yaml: docker(to), actor: OWNER });
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.code).toBe('widening_needs_confirmation');
    expect(r.diff?.widens).toEqual(['workspace.network']);
  });

  it('saves with confirmWiden', async () => {
    const { service } = makeService();
    await service.save({ yaml: docker('none'), actor: OWNER });
    const r = await service.save({ yaml: docker('open'), actor: OWNER, confirmWiden: true });
    expect(r.ok && r.diff.widens).toEqual(['workspace.network']);
  });

  it('closing the network, or leaving it open, needs no confirm', async () => {
    const { service } = makeService();
    await service.save({ yaml: docker('open'), actor: OWNER });
    expect((await service.save({ yaml: docker('none'), actor: OWNER })).ok).toBe(true);
    expect((await service.save({ yaml: docker(), actor: OWNER, confirmWiden: true })).ok).toBe(
      true,
    );
    expect((await service.save({ yaml: docker('open'), actor: OWNER })).ok).toBe(true);
  });
});
