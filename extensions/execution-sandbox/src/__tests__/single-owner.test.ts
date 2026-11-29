// Plan 08 S4 / plan 07 D11: only `SandboxLifecycleManager` (src/manager.ts)
// calls a provider's lifecycle methods. A string scan with an explicit
// allowlist (the plan's stated fallback to a type-aware scan): any receiver
// whose name ends in "provider" (any case) calling create/hibernate/restore/
// destroy/snapshot outside the allowed files fails. The contract kit is
// allowed because it exercises providers directly by design; the fake is the
// provider itself.
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { describe, expect, it } from 'vitest';

const ROOT = join(import.meta.dirname, '..', '..', '..', '..');
const SCAN = [
  join(ROOT, 'extensions', 'execution-sandbox', 'src'),
  join(ROOT, 'packages', 'wiring', 'src'),
];
const ALLOWED = new Set([
  'extensions/execution-sandbox/src/manager.ts',
  'extensions/execution-sandbox/src/conformance.ts',
]);
const LIFECYCLE = /\b\w*provider\??\.(create|hibernate|restore|destroy|snapshot)\s*\??\.?\(/i;

function walk(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) {
      if (entry === '__tests__' || entry === 'node_modules' || entry === 'fake') continue;
      out.push(...walk(full));
    } else if (entry.endsWith('.ts') && !entry.endsWith('.test.ts')) out.push(full);
  }
  return out;
}

describe('single owner of provider lifecycle calls (plan 08 S4)', () => {
  it('only manager.ts (and the contract kit) call create/hibernate/restore/destroy/snapshot on a provider', () => {
    const offenders: string[] = [];
    for (const dir of SCAN) {
      for (const file of walk(dir)) {
        const rel = relative(ROOT, file);
        if (ALLOWED.has(rel)) continue;
        readFileSync(file, 'utf-8')
          .split('\n')
          .forEach((line, i) => {
            if (LIFECYCLE.test(line)) offenders.push(`${rel}:${i + 1}: ${line.trim()}`);
          });
      }
    }
    expect(offenders).toEqual([]);
  });

  it('the scan sees the manager calls it allows (so the pattern is live)', () => {
    const src = readFileSync(join(ROOT, 'extensions/execution-sandbox/src/manager.ts'), 'utf-8');
    for (const m of ['create', 'hibernate', 'restore', 'destroy']) {
      expect(
        src.split('\n').some((l) => LIFECYCLE.test(l) && l.includes(`.${m}(`)),
        m,
      ).toBe(true);
    }
  });
});
