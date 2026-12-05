import { describe, expect, it } from 'vitest';
import * as barrel from '../index';

// D8.4: held-out-only loaders must never leave the package barrel.
describe('eval-harness barrel surface', () => {
  const names = Object.keys(barrel).sort();

  it('does not export a held-out-only loader', () => {
    expect(names).not.toContain('loadHeldOutTasks');
    expect(names.filter((n) => /held.?out/i.test(n))).toEqual([]);
  });

  it('exposes loadSuite (split is a required argument)', () => {
    expect(names).toContain('loadSuite');
  });

  it('matches the sorted export-name snapshot', () => {
    expect(names).toMatchSnapshot();
  });
});
