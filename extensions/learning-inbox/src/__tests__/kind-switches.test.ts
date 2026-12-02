import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

// Plan 05 Task G2 / risk R10: every `switch` over a candidate kind names all of `CandidateKind` and
// ends in `assertNever`. The compiler enforces the same (`assertNever` in store.ts); this sweep fails
// first, with a file name, and also catches a switch that grew a `default` that swallows `variant`.

const ROOT = join(__dirname, '..', '..', '..', '..');
const FILES = [
  'extensions/learning-inbox/src/promote.ts',
  'extensions/learning-inbox/src/promotion-record.ts',
  'extensions/learning-inbox/src/auto-promotion.ts',
  'extensions/learning-inbox/src/store.ts',
  'packages/wiring/src/learning-pipeline.ts',
  'packages/wiring/src/learning-replay.ts',
  'apps/web/src/lib/learning.ts',
  'apps/ethos/src/commands/learning.ts',
];

/** The text of each `switch (...) { ... }` that has `case 'skill'` or `case 'expression'`. */
function kindSwitches(text: string): string[] {
  const out: string[] = [];
  for (const m of text.matchAll(/switch \([^)]*\) \{/g)) {
    let depth = 1;
    let i = (m.index ?? 0) + m[0].length;
    const start = i;
    while (i < text.length && depth > 0) {
      const c = text[i++];
      if (c === '{') depth += 1;
      else if (c === '}') depth -= 1;
    }
    const body = text.slice(start, i);
    if (/case '(skill|expression)'/.test(body)) out.push(body);
  }
  return out;
}

describe('R10 candidate kind switches', () => {
  it('CandidateKind is exactly skill | expression | variant | lesson (a new kind must update this sweep)', () => {
    const store = readFileSync(join(ROOT, 'extensions/learning-inbox/src/store.ts'), 'utf8');
    expect(store).toContain(
      "export type CandidateKind = 'skill' | 'expression' | 'variant' | 'lesson';",
    );
  });

  it('finds the switches (a scanner that finds none cannot pass)', () => {
    const n = FILES.map((f) => kindSwitches(readFileSync(join(ROOT, f), 'utf8')).length).reduce(
      (a, b) => a + b,
      0,
    );
    expect(n).toBeGreaterThanOrEqual(6);
  });

  it.each(FILES)('%s: every kind switch handles variant and has no swallowing default', (file) => {
    for (const body of kindSwitches(readFileSync(join(ROOT, file), 'utf8'))) {
      expect(body).toContain("case 'skill'");
      expect(body).toContain("case 'expression'");
      expect(body).toContain("case 'variant'");
      expect(body).toContain("case 'lesson'");
      // No `default`, or a default that throws via `assertNever`: never one that returns.
      // promotion-record.ts parses an unvalidated stored string, so its default is `return null` by design.
      if (body.includes('default:') && !file.endsWith('promotion-record.ts')) {
        expect(body).toMatch(/default:\s*(?:return\s+|throw\s+)?assertNever\(/);
      }
    }
  });
});
