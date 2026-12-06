// Review S4: level 1 and up do nothing in P1, so a charter that asks for them is refused
// (`level_not_available`) at save, in preflight and on load, instead of saved as an unkept promise.

import { describe, expect, it } from 'vitest';
import { checkCharterAgainstConstitution, MAX_AVAILABLE_LEVEL, parseCharter } from '../charter';
import { preflightMission } from '../preflight';
import { charterDoc, fakeProbes, makeService, OPEN_CONSTITUTION, OWNER, yamlOf } from './fixtures';

const WORDS = 'only planning (level 0) is available in this release';

describe('level cap', () => {
  it('is 0 in this release', () => {
    expect(MAX_AVAILABLE_LEVEL).toBe(0);
  });

  it('save refuses level 1 with level_not_available and writes nothing', async () => {
    const s = makeService({ maxAvailableLevel: undefined });
    const r = await s.service.save({
      yaml: yamlOf(charterDoc({ id: 'm1', level: 1, workspace: { provider: 'e2b' } })),
      actor: OWNER,
    });
    expect(r).toMatchObject({ ok: false, code: 'level_not_available' });
    expect(r.ok ? '' : r.message).toContain(WORDS);
    expect(s.store.getMission('m1')).toBeNull();
  });

  it('save accepts level 0', async () => {
    const s = makeService({ maxAvailableLevel: undefined });
    const r = await s.service.save({
      yaml: yamlOf(charterDoc({ id: 'm1', level: 0 })),
      actor: OWNER,
    });
    expect(r.ok).toBe(true);
  });

  it('preflight reports the same code', async () => {
    const res = await preflightMission({
      yaml: yamlOf(charterDoc({ id: 'm1', level: 2, workspace: { provider: 'e2b' } })),
      constitution: OPEN_CONSTITUTION,
      probes: fakeProbes(),
      environment: false,
    });
    expect(res.ok).toBe(false);
    expect(res.checks.find((c) => c.status === 'fail')).toMatchObject({
      code: 'level_not_available',
    });
  });

  it('the load-time check (revalidate) runs the same function', () => {
    const parsed = parseCharter(yamlOf(charterDoc({ id: 'm1', level: 1 })));
    if (!parsed.ok) throw new Error('charter should parse');
    const issues = checkCharterAgainstConstitution(parsed.charter, OPEN_CONSTITUTION);
    expect(issues.map((i) => i.code)).toContain('level_not_available');
    // The seam P2 replaces with a raised constant.
    expect(
      checkCharterAgainstConstitution(parsed.charter, OPEN_CONSTITUTION, {
        maxAvailableLevel: 1,
      }).map((i) => i.code),
    ).not.toContain('level_not_available');
  });
});
