// Enforcer for plan 08 §Global constraints: no `process.env` in execution-e2b
// source (the API key comes from the vault through the factory context).
// archcheck's `tools-read-env-through-ctx` covers only `extensions/tools-*`,
// so this scan is the guarantee (CLAUDE.md rule 12).
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { describe, expect, it } from 'vitest';

const SRC = join(import.meta.dirname, '..');

function walk(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) {
      if (entry === '__tests__') continue;
      out.push(...walk(full));
    } else if (entry.endsWith('.ts') && !entry.endsWith('.test.ts')) {
      out.push(full);
    }
  }
  return out;
}

describe('execution-e2b reads no process.env', () => {
  it('no non-test source file mentions process.env', () => {
    const files = walk(SRC);
    expect(files.length).toBeGreaterThan(0);
    const offenders = files.filter((f) => /process\s*\.\s*env/.test(readFileSync(f, 'utf-8')));
    expect(offenders.map((f) => relative(SRC, f))).toEqual([]);
  });
});
