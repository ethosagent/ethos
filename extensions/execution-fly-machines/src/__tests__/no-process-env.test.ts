// Enforcer for plan 08 §Global constraints: no `process.env` and no global `fetch` in
// execution-fly-machines source (the token comes from the vault, the transport is injected).
// archcheck's `tools-read-env-through-ctx` covers only `extensions/tools-*`, so this scan is the
// guarantee (CLAUDE.md rule 12).
import { readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { assertNoProcessEnv, sourceFiles } from '@ethosagent/execution-sandbox/scan';
import { describe, expect, it } from 'vitest';

const SRC = join(import.meta.dirname, '..');

describe('execution-fly-machines reads no host env and no global fetch', () => {
  it('no source file mentions process.env', () => assertNoProcessEnv(SRC));

  it('no source file calls the global fetch (only the injected conn.fetch / deps.fetch)', () => {
    const strip = (s: string) => s.replace(/\/\/.*$/gm, '');
    const offenders = sourceFiles(SRC).filter((f) =>
      /(?<![.\w])fetch\s*\(|globalThis\s*\.\s*fetch/.test(strip(readFileSync(f, 'utf-8'))),
    );
    expect(offenders.map((f) => relative(SRC, f))).toEqual([]);
  });
});
