// Review S4, raised by P2 Task 2.5c: levels 2 and up do nothing yet, so a charter that asks for them
// is refused (`level_not_available`) at save, in preflight and on load, instead of saved as an
// unkept promise. Level 1 (briefs to goals, pull requests, pushes to a granted local bare repo) runs.

import { describe, expect, it } from 'vitest';
import { checkCharterAgainstConstitution, MAX_AVAILABLE_LEVEL, parseCharter } from '../charter';
import { preflightMission } from '../preflight';
import { charterDoc, fakeProbes, makeService, OPEN_CONSTITUTION, OWNER, yamlOf } from './fixtures';

const WORDS = 'levels 0 and 1';

describe('level cap', () => {
  it('is 1 in this release', () => {
    expect(MAX_AVAILABLE_LEVEL).toBe(1);
  });

  it('save refuses level 2 with level_not_available and writes nothing', async () => {
    const s = makeService({ maxAvailableLevel: undefined });
    const r = await s.service.save({
      yaml: yamlOf(charterDoc({ id: 'm1', level: 2, workspace: { provider: 'e2b' } })),
      actor: OWNER,
    });
    expect(r).toMatchObject({ ok: false, code: 'level_not_available' });
    expect(r.ok ? '' : r.message).toContain(WORDS);
    expect(s.store.getMission('m1')).toBeNull();
  });

  it('save accepts levels 0 and 1', async () => {
    const s = makeService({ maxAvailableLevel: undefined });
    for (const [id, level] of [
      ['m0', 0],
      ['m1', 1],
    ] as const) {
      const r = await s.service.save({
        yaml: yamlOf(charterDoc({ id, level, workspace: { provider: 'e2b' } })),
        actor: OWNER,
      });
      expect(r.ok).toBe(true);
    }
  });

  it('preflight reports the same code for level 2', async () => {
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
    const parsed = parseCharter(yamlOf(charterDoc({ id: 'm1', level: 2 })));
    if (!parsed.ok) throw new Error('charter should parse');
    const issues = checkCharterAgainstConstitution(parsed.charter, OPEN_CONSTITUTION);
    expect(issues.map((i) => i.code)).toContain('level_not_available');
    expect(
      checkCharterAgainstConstitution(parsed.charter, OPEN_CONSTITUTION, {
        maxAvailableLevel: 2,
      }).map((i) => i.code),
    ).not.toContain('level_not_available');
    const level1 = parseCharter(yamlOf(charterDoc({ id: 'm1', level: 1 })));
    if (!level1.ok) throw new Error('charter should parse');
    expect(
      checkCharterAgainstConstitution(level1.charter, OPEN_CONSTITUTION).map((i) => i.code),
    ).not.toContain('level_not_available');
  });
});
