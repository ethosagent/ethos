// The public-suite modules form no value-import cycle (S4 minor: suites → grader → import → run
// → suites used to). A cycle makes a module-level constant read `undefined` at load in one order.
// Type-only imports are erased at runtime and do not count.

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const SRC = join(import.meta.dirname, '..');

/** The `./x` modules `file` imports for a value (skips `import type` and all-`type` braces). */
function valueImports(file: string): string[] {
  const text = readFileSync(join(SRC, `${file}.ts`), 'utf8');
  const out: string[] = [];
  for (const m of text.matchAll(/^import\s+(type\s+)?([\s\S]*?)\s+from\s+'\.\/([^']+)';/gm)) {
    if (m[1] !== undefined) continue;
    const braces = /^\{([\s\S]*)\}$/.exec((m[2] ?? '').trim());
    const names = braces
      ? (braces[1] ?? '')
          .split(',')
          .map((n) => n.trim())
          .filter(Boolean)
      : [];
    if (braces && names.every((n) => n.startsWith('type '))) continue;
    out.push(m[3] ?? '');
  }
  return out;
}

function cycleFrom(start: string): string[] | null {
  const walk = (at: string, path: string[]): string[] | null => {
    for (const next of valueImports(at)) {
      if (next === start) return [...path, next];
      if (path.includes(next) || next === 'index') continue;
      const found = walk(next, [...path, next]);
      if (found) return found;
    }
    return null;
  };
  return walk(start, [start]);
}

describe('public-suite module graph', () => {
  it.each([
    'eval-public-suites',
    'eval-public-grader',
    'eval-public-import',
    'eval-public-runs',
    'eval-registry-digest',
  ])('%s is on no value-import cycle', (mod) => {
    expect(cycleFrom(mod)).toBeNull();
  });

  it('reads type-only imports as no edge', () => {
    expect(valueImports('eval-public-suites')).not.toContain('eval-run');
  });
});
