// Review S5: `missions.maxConcurrent` is enforced where a mission becomes active: draft activation,
// resume, the kill switch's resume and a charter save that resumes. Counted inside the move's transaction.

import { describe, expect, it } from 'vitest';
import { charterDoc, OWNER, yamlOf } from './fixtures';
import { realSetup, thrown } from './real-fixtures';

async function two() {
  const s = realSetup();
  for (const id of ['m1', 'm2']) {
    const r = await s.service.save({
      yaml: yamlOf(charterDoc({ id, level: 0 })),
      actor: OWNER,
    });
    if (!r.ok) throw new Error(r.message);
  }
  const activate = (id: string, maxActive?: number) =>
    s.machine.transition(
      id,
      {
        state: 'active',
        expectedCharterSha256: s.row(id).charterSha256,
        ...(maxActive !== undefined ? { maxActive } : {}),
      },
      OWNER.id,
    );
  return { ...s, activate };
}

describe('missions.maxConcurrent', () => {
  it('refuses a draft activation at the ceiling and allows it below', async () => {
    const s = await two();
    s.activate('m1', 1);
    expect(thrown(() => s.activate('m2', 1))).toMatch(/^max_concurrent_reached/);
    expect(s.row('m2').state).toBe('draft');
    expect(s.store.listEvents('m2').some((e) => e.kind === 'state_changed')).toBe(false);
    s.activate('m2', 2);
    expect(s.row('m2').state).toBe('active');
  });

  it('refuses a resume at the ceiling', async () => {
    const s = await two();
    s.activate('m1');
    s.machine.transition(
      'm1',
      { state: 'paused', pausedReason: { code: 'owner_paused', message: 'away' } },
      OWNER.id,
    );
    s.activate('m2');
    expect(
      thrown(() => s.machine.transition('m1', { state: 'active', maxActive: 1 }, OWNER.id)),
    ).toMatch(/^max_concurrent_reached/);
    expect(s.row('m1').state).toBe('paused');
  });

  it('no ceiling when unset, and a pause is never refused', async () => {
    const s = await two();
    s.activate('m1');
    s.activate('m2');
    expect(
      s.machine.transition(
        'm1',
        {
          state: 'paused',
          maxActive: 0,
          pausedReason: { code: 'owner_paused', message: 'away' },
        },
        OWNER.id,
      ).state,
    ).toBe('paused');
  });

  it('a charter save that resumes a paused mission is refused at the ceiling', async () => {
    const s = realSetup({
      constitution: {
        missions: { enabled: true, maxLevel: 4, maxUsdPerDay: 100, maxConcurrent: 1 },
      },
    });
    const yaml = (id: string) => yamlOf(charterDoc({ id, level: 0 }));
    for (const id of ['m1', 'm2']) await s.service.save({ yaml: yaml(id), actor: OWNER });
    const activate = (id: string) =>
      s.machine.transition(
        id,
        { state: 'active', expectedCharterSha256: s.row(id).charterSha256 },
        OWNER.id,
      );
    activate('m1');
    s.machine.transition(
      'm1',
      { state: 'paused', pausedReason: { code: 'reassign_pending', message: 'x' } },
      OWNER.id,
    );
    activate('m2');
    // Saving m1 clears its reassign pause, which would resume it: one mission is already active.
    const res = await s.service.save({ yaml: `${yaml('m1')}# touched\n`, actor: OWNER });
    expect(res).toMatchObject({ ok: false, code: 'max_concurrent_reached' });
    expect(s.row('m1').state).toBe('paused');
  });

  it('rejects a malformed ceiling before any write', async () => {
    const s = await two();
    expect(thrown(() => s.activate('m1', -1))).toMatch(/^invalid_column: maxActive/);
    expect(thrown(() => s.activate('m1', 1.5))).toMatch(/^invalid_column: maxActive/);
    expect(s.row('m1').state).toBe('draft');
  });
});
