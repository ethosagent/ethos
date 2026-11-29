// Enforcer for plan 08 §Global constraints: no `process.env` in execution-sandbox source (credentials
// come from the vault through the factory context). archcheck's `tools-read-env-through-ctx`
// covers only `extensions/tools-*`, so this scan is the guarantee (CLAUDE.md rule 12).
import { join } from 'node:path';
import { describe, it } from 'vitest';
import { assertNoProcessEnv } from './scan';

describe('execution-sandbox reads no process.env', () => {
  it('no non-test source file mentions process.env', () =>
    assertNoProcessEnv(join(import.meta.dirname, '..')));
});
