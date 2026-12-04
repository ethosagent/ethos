import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

// Plan 05 D6 / Enforcement map: the engine has no write port to `personalities/`. Structural pin:
// no non-test source file in this package calls a Storage write, uses node:fs, or names
// `writeDefinitionBytes`. blobs.ts writes only through the injected ContentStore (`put`).

const SRC = join(__dirname, '..');
const FORBIDDEN = [
  /\bwriteAtomic\b/,
  /\bwriteDefinitionBytes\b/,
  /\.write\(/,
  /\.append\(/,
  /\.remove\(/,
  /\.rename\(/,
  /node:fs/,
  /\bwriteFile(Sync)?\b/,
  /\bunlink(Sync)?\b/,
];

describe('no live writes', () => {
  it('no source file under extensions/harness-evolution/src writes files', () => {
    const offenders: string[] = [];
    for (const name of readdirSync(SRC)) {
      if (!name.endsWith('.ts')) continue;
      const text = readFileSync(join(SRC, name), 'utf8')
        .split('\n')
        .filter((l) => !l.trim().startsWith('//') && !l.trim().startsWith('*'))
        .join('\n');
      for (const re of FORBIDDEN) if (re.test(text)) offenders.push(`${name}: ${re}`);
    }
    expect(offenders).toEqual([]);
  });

  it('the package declares no dependency that could write the live dir', () => {
    const pkg: unknown = JSON.parse(readFileSync(join(SRC, '..', 'package.json'), 'utf8'));
    const deps = Object.keys((pkg as { dependencies: Record<string, string> }).dependencies);
    expect(deps.sort()).toEqual([
      '@ethosagent/personalities',
      '@ethosagent/sqlite',
      '@ethosagent/types',
    ]);
  });
});
