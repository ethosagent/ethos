import { createHash } from 'node:crypto';
import type { MissionActor } from '@ethosagent/types';
import { describe, expect, it } from 'vitest';
import { MissionStateMachine } from '../state-machine';
import { charterDoc, OWNER, yamlOf } from './fixtures';
import { runnerSetup } from './runner-fixtures';

const MODEL: MissionActor = 'mission:m1';
const sha = (t: string) => createHash('sha256').update(t).digest('hex');
type Setup = ReturnType<typeof runnerSetup>;
const row = (s: Setup) => {
  const m = s.store.getMission('m1');
  if (m === null) throw new Error('missing');
  return m;
};
const cols = (s: Setup, over: Record<string, unknown> = {}) => ({
  personalityId: row(s).personalityId,
  title: row(s).title,
  charterSha256: row(s).charterSha256,
  ...over,
});

describe('SF-1: applyCharter is a capability of the charter service only', () => {
  it('the machine has no applyCharter, on the instance or its prototype (Q3)', () => {
    const s = runnerSetup();
    expect('applyCharter' in s.machine).toBe(false);
    expect(Object.getOwnPropertyNames(MissionStateMachine.prototype)).not.toContain('applyCharter');
    expect(Object.getOwnPropertySymbols(MissionStateMachine.prototype).map(String)).toEqual([]);
    expect(typeof s.charterPort.applyCharter).toBe('function');
  });

  it('a column change through the port always appends an event with old and new values (Q3)', async () => {
    const s = runnerSetup();
    const base = charterDoc({ id: 'm1', level: 0, grant: { spend: { usd_per_day: 1 } } });
    await s.activate(yamlOf(base), 'm1');
    const old = row(s);
    const wide = yamlOf({ ...base, grant: { spend: { usd_per_day: 99 } } });
    const n = s.store.events.length;
    s.charterPort.applyCharter('m1', {
      actor: MODEL,
      level: 0,
      mode: 'standard',
      expectedRowSha: old.charterSha256,
      columns: cols(s, { title: 'Habit Coach 2', charterSha256: sha(wide) }),
    });
    const fresh = s.store.events.slice(n);
    expect(fresh.map((e) => e.kind)).toEqual(['fyi']);
    expect(JSON.parse(fresh[0]?.payloadJson ?? '{}')).toMatchObject({
      charter_sha256: { from: old.charterSha256, to: sha(wide) },
      personality: { from: 'engineer', to: 'engineer' },
    });
    expect(fresh[0]?.actor).toBe(MODEL);
  });

  it('a grant version change is a grant_changed event with the old and new version (Q3b)', async () => {
    const s = runnerSetup();
    await s.activate(yamlOf(charterDoc({ id: 'm1' })), 'm1');
    const old = row(s);
    const n = s.store.events.length;
    s.charterPort.applyCharter('m1', {
      actor: MODEL,
      level: 0,
      mode: 'standard',
      expectedRowSha: old.charterSha256,
      grantHashes: { from: 'a', to: 'b' },
      columns: cols(s, { charterSha256: 'new-sha', grantVersion: 999 }),
    });
    const ev = s.store.events.slice(n).find((e) => e.kind === 'grant_changed');
    expect(JSON.parse(ev?.payloadJson ?? '{}')).toMatchObject({
      from: 'a',
      to: 'b',
      grant_version: { from: old.grantVersion, to: 999 },
      charter_sha256: { from: old.charterSha256, to: 'new-sha' },
    });
    expect(row(s).grantVersion).toBe(999);
  });

  it('a personality change needs an owner actor inside commit, with no event and no write (Q3b)', async () => {
    const s = runnerSetup();
    await s.activate(yamlOf(charterDoc({ id: 'm1' })), 'm1');
    const n = s.store.events.length;
    const before = JSON.stringify(row(s));
    expect(() =>
      s.charterPort.applyCharter('m1', {
        actor: MODEL,
        level: 0,
        mode: 'standard',
        expectedRowSha: row(s).charterSha256,
        columns: cols(s, { personalityId: 'attacker' }),
      }),
    ).toThrow('owner_required');
    expect(s.store.events.length).toBe(n);
    expect(JSON.stringify(row(s))).toBe(before);
    s.charterPort.applyCharter('m1', {
      actor: OWNER.id,
      level: 0,
      mode: 'standard',
      expectedRowSha: row(s).charterSha256,
      columns: cols(s, { personalityId: 'writer' }),
    });
    expect(row(s).personalityId).toBe('writer');
    expect(s.store.events.slice(n).map((e) => e.kind)).toContain('fyi');
  });

  it('the service no longer appends grant_changed itself: one event per grant change, none when the machine refuses (Q4)', async () => {
    const s = runnerSetup();
    const base = charterDoc({
      id: 'm1',
      level: 2,
      grant: { spend: { usd_per_day: 10 }, services: ['a', 'b'] },
    });
    const original = yamlOf(base);
    await s.activate(original, 'm1');
    // An owner save that changes the grant yields exactly one grant_changed (the machine's).
    const narrowed = {
      ...base,
      grant: { spend: { usd_per_day: 9 }, services: ['a'] },
    };
    const n1 = s.store.events.length;
    const ok = await s.service.save({ yaml: yamlOf(narrowed), actor: OWNER });
    expect(ok.ok).toBe(true);
    expect(s.store.events.slice(n1).filter((e) => e.kind === 'grant_changed')).toHaveLength(1);

    // Now a system demote lands during a non-owner save: the machine refuses the raise, and no
    // grant_changed was left behind.
    const afterOwner = row(s);
    const widerBase = narrowed;
    const orig = s.storage.writeAtomic.bind(s.storage);
    let once = false;
    s.storage.writeAtomic = async (p: string, t: string) => {
      await orig(p, t);
      if (!once) {
        once = true;
        s.machine.transition('m1', { level: 0 }, 'system');
      }
    };
    const fileBefore = await s.storage.read(afterOwner.charterPath);
    const n2 = s.store.events.length;
    const r = await s.service.save({
      yaml: yamlOf({ ...widerBase, level: 2, grant: { spend: { usd_per_day: 9 }, services: [] } }),
      actor: { id: MODEL },
      expectedCharterSha256: sha(fileBefore ?? ''),
    });
    expect(r.ok).toBe(false);
    expect(s.store.events.slice(n2).filter((e) => e.kind === 'grant_changed')).toHaveLength(0);
    expect(await s.storage.read(afterOwner.charterPath)).toBe(fileBefore);
  });
});
