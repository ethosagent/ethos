// plan actionable-failures L1.3 — enforcer for "a spawn whose failure is
// reported does not discard stderr" in this package (the archcheck rule
// `spawn-stderr-reported` is only a REQUEST until the maintainer decides, K3).
// A spawn that discards stderr (`stdio: 'ignore'`, or an array whose stderr slot
// is 'ignore') must carry a `// best-effort: <why>` marker on the spawn line or
// within the two lines above it.
//
// BLIND SPOTS (this scan is a regex over lines, not archcheck; K3): a `stdio`
// array split over several lines; `stdio: someIdentifier`; `spawnSync` and
// `execFile*` (which have their own stderr semantics); and the marker window is
// shared, so one marker above two adjacent spawns marks both. A new spawn that
// slips past these is a review item until the archcheck rule exists.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const FILES = ['index.ts', 'frames.ts'];
const MARKER = /\/\/\s*best-effort:\s*\S/;

/** Does this `stdio:` text discard stderr? */
function discardsStderr(line: string): boolean {
  if (/stdio:\s*'ignore'/.test(line)) return true;
  const arr = /stdio:\s*\[([^\]]*)\]/.exec(line);
  if (!arr) return false;
  const slots = (arr[1] ?? '').split(',').map((s) => s.trim());
  return slots[2] === "'ignore'";
}

function violations(src: string): string[] {
  const lines = src.split('\n');
  const out: string[] = [];
  lines.forEach((line, i) => {
    if (!line.includes('stdio:') || !discardsStderr(line)) return;
    // The spawn call starts on this line or within the 15 lines above.
    let start = i;
    for (let j = i; j >= Math.max(0, i - 15); j--) {
      if (/\bspawn\(/.test(lines[j] ?? '')) {
        start = j;
        break;
      }
    }
    const window = lines.slice(Math.max(0, start - 2), i + 1);
    if (!window.some((l) => MARKER.test(l))) out.push(`line ${i + 1}: ${line.trim()}`);
  });
  return out;
}

describe('no silent spawn in execution-docker', () => {
  for (const file of FILES) {
    it(`${file}: every stderr-discarding spawn is marked best-effort`, () => {
      const src = readFileSync(join(import.meta.dirname, '..', file), 'utf-8');
      expect(violations(src)).toEqual([]);
    });
  }

  it('the scanner itself flags an unmarked spawn and accepts a marked one', () => {
    expect(violations("const c = spawn('docker', a, { stdio: 'ignore' });")).toHaveLength(1);
    expect(
      violations("const c = spawn('docker', a, { stdio: ['ignore', 'pipe', 'ignore'] });"),
    ).toHaveLength(1);
    expect(
      violations("// best-effort: teardown\nconst c = spawn('docker', a, { stdio: 'ignore' });"),
    ).toHaveLength(0);
    expect(
      violations("const c = spawn('docker', a, { stdio: ['ignore', 'pipe', 'pipe'] });"),
    ).toHaveLength(0);
  });
});
