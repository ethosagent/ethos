// Review S4: a level this release does not run is refused (`level_not_available`) at save, in
// preflight and on load, instead of saved as an unkept promise. Levels 0 to 3 run; level 4 does not
// (owner decision: the cap is 3, so L4 stays refused).

import { describe, expect, it } from 'vitest';
import { checkCharterAgainstConstitution, MAX_AVAILABLE_LEVEL, parseCharter } from '../charter';
import { preflightMission } from '../preflight';
import { charterDoc, fakeProbes, makeService, OPEN_CONSTITUTION, OWNER, yamlOf } from './fixtures';

const WORDS = 'levels 0 to 3';

describe('level cap', () => {
  it('is 3 in this release', () => {
    expect(MAX_AVAILABLE_LEVEL).toBe(3);
  });

  it('save refuses level 4 with level_not_available and writes nothing', async () => {
    const s = makeService({ maxAvailableLevel: undefined });
    const r = await s.service.save({
      yaml: yamlOf(charterDoc({ id: 'm1', level: 4, workspace: { provider: 'e2b' } })),
      actor: OWNER,
    });
    expect(r).toMatchObject({ ok: false, code: 'level_not_available' });
    expect(r.ok ? '' : r.message).toContain(WORDS);
    expect(s.store.getMission('m1')).toBeNull();
  });

  it('save accepts levels 0 to 3 and a saved level 3 charter loads back', async () => {
    const s = makeService({ maxAvailableLevel: undefined });
    for (const [id, level] of [
      ['m0', 0],
      ['m1', 1],
      ['m2', 2],
      ['m3', 3],
    ] as const) {
      const r = await s.service.save({
        yaml: yamlOf(charterDoc({ id, level, workspace: { provider: 'e2b' } })),
        actor: OWNER,
      });
      expect(r.ok).toBe(true);
    }
    expect((await s.service.load('m3'))?.level).toBe(3);
  });

  it('preflight reports the same code for level 4 and passes the cap for level 3', async () => {
    const run = (level: number) =>
      preflightMission({
        yaml: yamlOf(charterDoc({ id: 'm1', level, workspace: { provider: 'e2b' } })),
        constitution: OPEN_CONSTITUTION,
        probes: fakeProbes(),
        environment: false,
      });
    const res = await run(4);
    expect(res.ok).toBe(false);
    expect(res.checks.find((c) => c.status === 'fail')).toMatchObject({
      code: 'level_not_available',
    });
    expect((await run(3)).checks.map((c) => c.code)).not.toContain('level_not_available');
  });

  it('the load-time check (revalidate) runs the same function', () => {
    const parsed = parseCharter(yamlOf(charterDoc({ id: 'm1', level: 4 })));
    if (!parsed.ok) throw new Error('charter should parse');
    const issues = checkCharterAgainstConstitution(parsed.charter, OPEN_CONSTITUTION);
    expect(issues.map((i) => i.code)).toContain('level_not_available');
    expect(
      checkCharterAgainstConstitution(parsed.charter, OPEN_CONSTITUTION, {
        maxAvailableLevel: 4,
      }).map((i) => i.code),
    ).not.toContain('level_not_available');
    const level3 = parseCharter(yamlOf(charterDoc({ id: 'm1', level: 3 })));
    if (!level3.ok) throw new Error('charter should parse');
    expect(
      checkCharterAgainstConstitution(level3.charter, OPEN_CONSTITUTION).map((i) => i.code),
    ).not.toContain('level_not_available');
  });
});
