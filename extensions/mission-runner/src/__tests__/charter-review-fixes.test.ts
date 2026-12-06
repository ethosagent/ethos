import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { checkCharterAgainstConstitution, describeWidening, parseCharter } from '../charter';
import { CHAT, charterDoc, makeService, OWNER, shaOf, yamlOf } from './fixtures';

const FILE = '/home/.ethos/missions/habit-coach/charter.yaml';
const y = (over: Record<string, unknown> = {}) =>
  yamlOf(charterDoc({ workspace: { provider: 'e2b' }, ...over }));
const sha = (s: string) => createHash('sha256').update(s).digest('hex');
const g = (grant: Record<string, unknown>) =>
  ({ level: 0, mode: 'standard', grant }) as Parameters<typeof describeWidening>[0];

describe('save is serialized per mission and can carry a compare-and-set sha', () => {
  it('an owner narrowing and a stale chat save in flight: the owner value survives', async () => {
    const ctx = makeService();
    const { service, storage } = ctx;
    const wide = y({ grant: { spend: { usd_per_day: 50 } } });
    await service.save({ yaml: wide, actor: OWNER });
    const owner = service.save({
      yaml: y({ grant: { spend: { usd_per_day: 1 } } }),
      actor: OWNER,
    });
    const stale = service.save({
      yaml: wide.replace('Habit Coach', 'Chat edit'),
      actor: CHAT,
      ...shaOf(ctx),
    });
    const [a, b] = await Promise.all([owner, stale]);
    expect(a.ok).toBe(true);
    expect(!b.ok && b.code).toBe('charter_conflict');
    const f = parseCharter((await storage.read(FILE)) ?? '');
    expect(f.ok && f.charter.grant.spend?.usd_per_day).toBe(1);
  });

  it('a stale expectedCharterSha256 is refused with charter_conflict', async () => {
    const { service } = makeService();
    const first = await service.save({ yaml: y(), actor: OWNER });
    expect(first.ok).toBe(true);
    await service.save({ yaml: y({ title: 'Two' }), actor: OWNER });
    const r = await service.save({
      yaml: y({ title: 'Three' }),
      actor: OWNER,
      expectedCharterSha256: first.ok ? first.charterSha256 : '',
    });
    expect(!r.ok && r.code).toBe('charter_conflict');
  });

  it('a matching expectedCharterSha256 saves', async () => {
    const { service } = makeService();
    const first = await service.save({ yaml: y(), actor: OWNER });
    const r = await service.save({
      yaml: y({ title: 'Two' }),
      actor: OWNER,
      expectedCharterSha256: first.ok ? first.charterSha256 : '',
    });
    expect(r.ok).toBe(true);
  });
});

describe('spend caps: removing or raising one widens, adding or lowering narrows', () => {
  const s = (o: Record<string, number>) => g({ spend: { usd_per_day: 5, ...o } });
  it('removal and raise are widening', () => {
    expect(describeWidening(s({ usd_total: 100 }), s({}))).toContain('grant.spend');
    expect(describeWidening(s({ one_off_max_usd: 1 }), s({}))).toContain('grant.spend');
    expect(describeWidening(s({ usd_total: 100 }), s({ usd_total: 200 }))).toContain('grant.spend');
    expect(describeWidening(s({ one_off_max_usd: 1 }), s({ one_off_max_usd: 2 }))).toContain(
      'grant.spend',
    );
    expect(
      describeWidening(g({ spend: { usd_per_day: 5 } }), g({ spend: { usd_per_day: 6 } })),
    ).toContain('grant.spend');
  });
  it('adding or lowering a cap, or dropping spend entirely, is narrowing', () => {
    expect(describeWidening(s({}), s({ usd_total: 100 }))).toEqual([]);
    expect(describeWidening(s({ usd_total: 100 }), s({ usd_total: 50 }))).toEqual([]);
    expect(describeWidening(s({ one_off_max_usd: 2 }), s({ one_off_max_usd: 1 }))).toEqual([]);
    expect(describeWidening(s({}), g({}))).toEqual([]);
  });
  it('a chat save that removes a cap is refused', async () => {
    const ctx = makeService();
    const { service } = ctx;
    await service.save({
      yaml: y({ grant: { spend: { usd_per_day: 5, usd_total: 50 } } }),
      actor: OWNER,
    });
    const r = await service.save({
      yaml: y({ grant: { spend: { usd_per_day: 5 } } }),
      actor: CHAT,
      ...shaOf(ctx),
    });
    expect(!r.ok && r.code).toBe('widening_requires_owner');
  });
});

describe('a charter changed outside the service pauses the mission', () => {
  const setup = async () => {
    const ctx = makeService();
    ctx.probes.personalityExists = async () => true;
    await ctx.service.save({ yaml: y(), actor: OWNER });
    ctx.store.updateMission('habit-coach', { state: 'active' });
    ctx.store.events.length = 0;
    return ctx;
  };

  it('a hand edit that widens pauses with charter_changed_outside_service and an event', async () => {
    const { service, store, storage } = await setup();
    const edited = y({ level: 4, mode: 'yolo' });
    await storage.writeAtomic(FILE, edited);
    const r = await service.revalidate('habit-coach');
    expect(!r.ok && r.code).toBe('charter_changed_outside_service');
    const m = store.getMission('habit-coach');
    expect(m?.state).toBe('paused');
    expect(m?.pausedReason).toContain('charter_changed_outside_service');
    const ev = store.events.find((e) => e.kind === 'state_changed');
    expect(ev?.actor).toBe('system');
    expect(JSON.parse(ev?.payloadJson ?? '{}')).toMatchObject({
      paused: true,
      context: { new_sha256: sha(edited), old_sha256: m?.charterSha256 },
    });
  });

  it('a row update that failed puts the file this save wrote back, so revalidate stays ok (N8)', async () => {
    const { service, store } = await setup();
    const real = store.updateMission.bind(store);
    store.updateMission = () => {
      throw new Error('disk full');
    };
    await expect(service.save({ yaml: y({ title: 'Half' }), actor: OWNER })).rejects.toThrow(
      'disk full',
    );
    store.updateMission = real;
    const r = await service.revalidate('habit-coach');
    expect(r.ok).toBe(true);
    expect(store.getMission('habit-coach')?.state).not.toBe('paused');
  });

  it('a file written but the row update failed, and the file was then replaced, pauses on the next revalidate', async () => {
    const { service, store, storage } = await setup();
    const real = store.updateMission.bind(store);
    const edited = y({ title: 'Someone else' });
    store.updateMission = () => {
      storage.writeAtomic(FILE, edited);
      throw new Error('disk full');
    };
    await expect(service.save({ yaml: y({ title: 'Half' }), actor: OWNER })).rejects.toThrow(
      'disk full',
    );
    store.updateMission = real;
    const r = await service.revalidate('habit-coach');
    expect(!r.ok && r.code).toBe('charter_changed_outside_service');
    expect(store.getMission('habit-coach')?.state).toBe('paused');
  });

  it('a different id or personality in the file pauses even at the same sha', async () => {
    const { service, store } = await setup();
    store.updateMission('habit-coach', { personalityId: 'writer' });
    const r = await service.revalidate('habit-coach');
    expect(!r.ok && r.code).toBe('charter_changed_outside_service');
  });

  it('the owner re-saving resolves it; chat cannot save over an outside edit', async () => {
    const { service, store, storage } = await setup();
    await storage.writeAtomic(FILE, y({ level: 4 }));
    await service.revalidate('habit-coach');
    const byChat = await service.save({
      yaml: y({ level: 4 }),
      actor: CHAT,
      expectedCharterSha256: createHash('sha256')
        .update(y({ level: 4 }))
        .digest('hex'),
    });
    expect(!byChat.ok && byChat.code).toBe('owner_required');
    const byOwner = await service.save({ yaml: y(), actor: OWNER });
    expect(byOwner.ok).toBe(true);
    expect(store.getMission('habit-coach')?.state).toBe('active');
    expect((await service.revalidate('habit-coach')).ok).toBe(true);
  });
});

describe('non-owners may change only an allowlist of fields', () => {
  const full = {
    level: 1,
    workspace: { provider: 'e2b' },
    delivery: { owner_channel: 'local' },
    breaker: { failed_deploys_24h: 1 },
    self_schedule: { max_pending: 2 },
    initiatives: ['a'],
    triggers: [{ git: ['ci_failed'] }],
    grant: { hardline_allowed: [{ class: 'payment', max_usd: 5 }] },
  };
  const cases: Array<[string, Record<string, unknown>]> = [
    ['owner_channel redirect', { delivery: { owner_channel: 'telegram:999' } }],
    ['breaker raise', { breaker: { failed_deploys_24h: 100 } }],
    ['ends_on extension', { stop: { ends_on: '2028-01-01' } }],
    ['max_pending raise', { self_schedule: { max_pending: 20 } }],
    [
      'new trigger',
      { triggers: [{ git: ['ci_failed'] }, { watch: { url: 'https://x', every_minutes: 1 } }] },
    ],
    ['workspace.provider change', { workspace: { provider: 'other' } }],
    ['initiatives change', { initiatives: ['a', 'b'] }],
    ['hardline narrowing', { grant: { hardline_allowed: [{ class: 'payment', max_usd: 1 }] } }],
  ];
  for (const [name, over] of cases) {
    it(`${name}: refused for chat, accepted for the owner`, async () => {
      const ctx = makeService();
      const { service } = ctx;
      await service.save({ yaml: y(full), actor: OWNER });
      const chat = await service.save({
        yaml: y({ ...full, ...over }),
        actor: CHAT,
        ...shaOf(ctx),
      });
      expect(!chat.ok && chat.code).toBe('owner_required');
      const owner = await service.save({ yaml: y({ ...full, ...over }), actor: OWNER });
      expect(owner.ok, JSON.stringify(owner)).toBe(true);
    });
  }

  it('chat may change title, outcome, north_star, versions and cadence', async () => {
    const { service, store } = makeService();
    await service.save({ yaml: y(full), actor: OWNER });
    const r = await service.save({
      yaml: y({
        ...full,
        title: 'New title',
        outcome: 'New outcome',
        north_star: { metric: 'm', target: 1 },
        versions: [{ id: 'v0', done_when: 'x' }],
        cadence: { report: '09:00' },
      }),
      actor: CHAT,
      expectedCharterSha256: store.getMission('habit-coach')?.charterSha256,
    });
    expect(r.ok, JSON.stringify(r)).toBe(true);
  });

  it('chat creating a draft with a redirected delivery is refused', async () => {
    const { service } = makeService();
    const r = await service.save({
      yaml: y({ delivery: { owner_channel: 'telegram:999' } }),
      actor: CHAT,
    });
    expect(!r.ok && r.code).toBe('owner_required');
  });
});

describe('owner identity comes from the actor id', () => {
  it('a mission actor claiming owner cannot widen', async () => {
    const { service } = makeService();
    const claim = { kind: 'owner', id: 'mission:habit-coach' } as never;
    const r = await service.save({ yaml: y({ level: 3 }), actor: claim });
    expect(!r.ok).toBe(true);
  });
  it('a mission actor cannot widen', async () => {
    const { service } = makeService();
    const r = await service.save({ yaml: y({ level: 3 }), actor: { id: 'mission:habit-coach' } });
    expect(!r.ok && r.code).toBe('widening_requires_owner');
  });
  it('owner:*, web:admin and cli are owners; reviewer and system are not', async () => {
    for (const id of ['owner:telegram:1', 'web:admin', 'cli'] as const) {
      const { service } = makeService();
      expect((await service.save({ yaml: y({ level: 3 }), actor: { id } })).ok, id).toBe(true);
    }
    for (const id of ['reviewer', 'system'] as const) {
      const { service } = makeService();
      const r = await service.save({ yaml: y({ level: 3 }), actor: { id } });
      expect(!r.ok && r.code, id).toBe('widening_requires_owner');
    }
  });
});

describe('reassign is audited', () => {
  const setup = async () => {
    const ctx = makeService();
    ctx.probes.personalityExists = async () => true;
    await ctx.service.save({ yaml: y(), actor: OWNER });
    ctx.store.updateMission('habit-coach', { state: 'active' });
    ctx.store.events.length = 0;
    return ctx;
  };

  it('pausing for a reassign appends an event', async () => {
    const { service, store } = await setup();
    await service.save({ yaml: y({ personality: 'writer' }), actor: CHAT, ...shaOf({ store }) });
    const ev = store.events.at(-1);
    expect(ev?.kind).toBe('state_changed');
    expect(ev?.actor).toBe('mission:habit-coach');
    expect(JSON.parse(ev?.payloadJson ?? '{}')).toMatchObject({
      context: { reassign_pending: true, personality_from: 'engineer', personality_to: 'writer' },
      reason_code: 'reassign_pending',
    });
  });

  it('confirming appends an event with the personality change', async () => {
    const { service, store } = await setup();
    await service.save({ yaml: y({ personality: 'writer' }), actor: OWNER });
    store.events.length = 0;
    const r = await service.save({
      yaml: y({ personality: 'writer' }),
      actor: OWNER,
      confirmReassign: true,
    });
    expect(r.ok && r.events).toContain('fyi');
    // The machine's own `fyi` (charter columns) comes first; the service's carries `resumed`.
    const ev = store.events.find((e) => e.kind === 'fyi' && e.payloadJson.includes('"resumed"'));
    expect(JSON.parse(ev?.payloadJson ?? '{}')).toEqual({
      personality: { from: 'engineer', to: 'writer' },
      resumed: true,
    });
  });

  it('the owner re-saving the original personality clears the pause', async () => {
    const { service, store } = await setup();
    await service.save({ yaml: y({ personality: 'writer' }), actor: OWNER });
    expect(store.getMission('habit-coach')?.pausedReasonCode).toBe('reassign_pending');
    store.events.length = 0;
    const r = await service.save({ yaml: y(), actor: OWNER });
    expect(r.ok).toBe(true);
    const m = store.getMission('habit-coach');
    expect(m?.state).toBe('active');
    expect(m?.pausedReason).toBeNull();
    expect(store.events.some((e) => e.kind === 'fyi')).toBe(true);
  });
});

describe('schema nits', () => {
  const codes = (doc: Record<string, unknown>) => {
    const r = parseCharter(yamlOf(charterDoc(doc)));
    return r.ok ? [] : r.issues.map((i) => i.code);
  };
  it('network.allow ports are 1..65535 with no leading zero', () => {
    for (const h of ['localhost:0', 'localhost:99999', 'localhost:03000']) {
      expect(codes({ grant: { network: { allow: [h] } } }), h).toContain('network_allow_not_local');
    }
    expect(codes({ grant: { network: { allow: ['localhost:65535', '127.0.0.1:1'] } } })).toEqual(
      [],
    );
  });
  it('ends_on must be a real calendar date', () => {
    expect(codes({ stop: { ends_on: '2027-13-45' } })).toContain('ends_on_invalid');
    expect(codes({ stop: { ends_on: '2027-02-30' } })).toContain('ends_on_invalid');
    expect(codes({ stop: { ends_on: '2028-02-29' } })).toEqual([]);
  });
  it('duplicate hardline classes are refused', () => {
    const hl = [
      { class: 'payment', max_usd: 10 },
      { class: 'payment', max_usd: 5 },
    ];
    expect(codes({ grant: { hardline_allowed: hl } })).toContain('hardline_class_duplicate');
  });
  it('mission id is at most 64 characters', () => {
    expect(codes({ id: 'a'.repeat(65) })).toContain('invalid_id');
    expect(codes({ id: 'a'.repeat(64) })).toEqual([]);
  });
  it('ends_on in the past or more than 5 years ahead is refused at save time', async () => {
    const { service } = makeService();
    const past = await service.save({ yaml: y({ stop: { ends_on: '2026-11-30' } }), actor: OWNER });
    expect(!past.ok && past.code).toBe('ends_on_in_past');
    const far = await service.save({ yaml: y({ stop: { ends_on: '2031-12-02' } }), actor: OWNER });
    expect(!far.ok && far.code).toBe('ends_on_too_far');
    const edge = await service.save({ yaml: y({ stop: { ends_on: '2031-12-01' } }), actor: OWNER });
    expect(edge.ok).toBe(true);
  });
  it('a constitution with no missions block refuses with missions_disabled', () => {
    const c = parseCharter(y());
    if (!c.ok) throw new Error('fixture invalid');
    expect(checkCharterAgainstConstitution(c.charter, {}).map((i) => i.code)).toContain(
      'missions_disabled',
    );
  });
});

describe('grant_changed carries hashes, not grants', () => {
  it('payload has the old and new SHA-256 of the canonical grant JSON', async () => {
    const { service, store } = makeService();
    await service.save({ yaml: y({ grant: { spend: { usd_per_day: 1 } } }), actor: OWNER });
    store.events.length = 0;
    await service.save({
      yaml: y({ grant: { spend: { usd_per_day: 2, usd_total: 9 } } }),
      actor: OWNER,
      confirmWiden: true,
    });
    const ev = store.events.find((e) => e.kind === 'grant_changed');
    const p = JSON.parse(ev?.payloadJson ?? '{}');
    expect(p.from).toBe(sha('{"spend":{"usd_per_day":1}}'));
    expect(p.to).toBe(sha('{"spend":{"usd_per_day":2,"usd_total":9}}'));
    expect(ev?.payloadJson).not.toContain('usd_total');
  });
});

describe('N-12: spend semantics (absent block = nothing granted; absent cap = no extra cap)', () => {
  const s = (spend?: Record<string, number>) => ({
    level: 0 as const,
    mode: 'standard' as const,
    grant: spend === undefined ? {} : { spend: { usd_per_day: 5, ...spend } },
  });
  it('adding a spend block widens, dropping it narrows', () => {
    expect(describeWidening(s(), s({}))).toContain('grant.spend');
    expect(describeWidening(s({}), s())).toEqual([]);
  });
  it('inside a block, adding a cap narrows and removing one widens', () => {
    expect(describeWidening(s({}), s({ usd_total: 10 }))).toEqual([]);
    expect(describeWidening(s({}), s({ one_off_max_usd: 1 }))).toEqual([]);
    expect(describeWidening(s({ usd_total: 10 }), s({}))).toContain('grant.spend');
    expect(describeWidening(s({ one_off_max_usd: 1 }), s({}))).toContain('grant.spend');
    expect(describeWidening(s({ usd_total: 10 }), s({ usd_total: 11 }))).toContain('grant.spend');
  });
});
