// Task 4.3 deferred findings: scope globs are checked. Enforcers: `parseScope` (act/milestone-validator.ts)
// and `MissionMilestones.plan` (act/milestones.ts, code `bad_scope`).

import { describe, expect, it } from 'vitest';
import { parseScope } from '../act/milestone-validator';
import { milestoneWorld, scopeOf } from './milestone-fixtures';

const scopeJson = (paths: string[]) => JSON.stringify(scopeOf(0, paths));

describe('parseScope refuses unsafe globs', () => {
  it.each([['/abs/**'], ['../x'], ['src/../../x'], ['**'], ['**/*'], ['src/**', '**/**']])(
    'refuses %s',
    (...paths) => {
      expect(parseScope(scopeJson(paths))).toBeNull();
    },
  );

  it('keeps ordinary globs', () => {
    expect(parseScope(scopeJson(['src/**', 'docs/*.md', '**/*.test.ts']))).not.toBeNull();
  });
});

describe('plan refuses a bad scope up front', () => {
  it.each([['/abs/**'], ['../x'], ['**']])('refuses %s at plan time', (glob) => {
    const w = milestoneWorld('standard');
    // The refusal comes before the "already planned" no-op, so the fixture's v0 plan is enough.
    const r = w.milestones.plan('m1', 'v0', [scopeOf(0), scopeOf(1, [glob])]);
    expect(r).toEqual({ ok: false, code: 'bad_scope', index: 1 });
    expect(w.h.store.listMilestones('m1', 'v0')).toHaveLength(3);
  });

  it('a clean list is written and reported ok', () => {
    const w = milestoneWorld('standard');
    expect(w.milestones.plan('m1', 'v0', [scopeOf(0)])).toEqual({ ok: true });
  });
});
