// Gates the committed bank in `pnpm test`: every suite under evals/suites must
// load (schema) and pass validateSuite's lint, including the checker-layout
// rule (task-root checker/ holds every file a command checker names, and no
// fixture/ ships a checker/). No Docker: the fail-then-pass validity gate (plan
// D4 a+b) lives in bank-validity.test.ts.
import { readdir } from 'node:fs/promises';
import { validateSuite } from '@ethosagent/eval-harness';
import { FsStorage } from '@ethosagent/storage-fs';
import { describe, expect, it } from 'vitest';
import { loadBankSuite, SUITES_ROOT } from './eval-bank-host-sandbox.fixtures';

async function suiteIds(): Promise<string[]> {
  const entries = await readdir(SUITES_ROOT, { withFileTypes: true });
  return entries
    .filter((e) => e.isDirectory() && !e.name.startsWith('.'))
    .map((e) => e.name)
    .sort();
}

describe('committed eval bank', () => {
  it('finds the five built-in suites', async () => {
    expect(await suiteIds()).toEqual(['coach', 'engineer', 'operator', 'researcher', 'reviewer']);
  });

  it('every suite loads and passes validateSuite lint with zero errors', async () => {
    const storage = new FsStorage();
    for (const suiteId of await suiteIds()) {
      const bank = await loadBankSuite(suiteId);
      expect(bank.suites.length, suiteId).toBe(1);
      expect(bank.suites[0]?.tasks.length ?? 0, suiteId).toBeGreaterThan(0);
      const result = await validateSuite(bank, { builtin: true, storage });
      expect(result.errors, suiteId).toEqual([]);
    }
  }, 60_000);
});
