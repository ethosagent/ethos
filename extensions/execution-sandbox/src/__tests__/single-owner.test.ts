// Plan 08 S4 / plan 07 D11: only `SandboxLifecycleManager` (src/manager.ts)
// calls a provider's lifecycle methods. A string scan with an explicit
// allowlist (the plan's stated fallback to a type-aware scan): any receiver
// whose name ends in "provider" (any case) calling create/hibernate/restore/
// destroy/snapshot/deleteSnapshot outside the allowed files fails. The contract kit is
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
  // A pass-through view (capabilities and probe tags only); the manager is still its only caller.
  'extensions/execution-sandbox/src/effective-provider.ts',
  // The credential-proxy decorator (plan 08 Wave 4): a pass-through that binds after create and
  // restore and destroys a box whose bind failed; the manager is still its only caller.
  'extensions/execution-sandbox/src/credential-proxy.ts',
  // The egress guard (plan sandbox-closeout T4): a pass-through that refuses egress `none` boxes
  // without the operator's opt-in; the manager is still its only caller.
  'extensions/execution-sandbox/src/egress-guard.ts',
  // The kit's proxy case drives a provider directly, like conformance.ts.
  'extensions/execution-sandbox/src/conformance-proxy.ts',
]);
const LIFECYCLE =
  /\b\w*provider\??\.(create|hibernate|restore|destroy|snapshot|deleteSnapshot)\s*\??\.?\(/i;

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
  it('only manager.ts (and the contract kit) call create/hibernate/restore/destroy/snapshot/deleteSnapshot on a provider', () => {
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

describe('activity recorder and read lease (plan 08 Tasks 1.5.1, 1.5.2)', () => {
  const RECORDER_OWNERS = new Set([
    'extensions/execution-sandbox/src/manager.ts',
    'extensions/execution-sandbox/src/backend.ts',
    'extensions/execution-sandbox/src/activity-feed.ts',
  ]);
  const scan = [...SCAN, join(ROOT, 'extensions', 'tools-sandbox', 'src')];

  it('activity recorder: only manager.ts and backend.ts record into the feed', () => {
    const offenders: string[] = [];
    for (const dir of scan) {
      for (const file of walk(dir)) {
        const rel = relative(ROOT, file);
        if (RECORDER_OWNERS.has(rel)) continue;
        if (/activityRecorder|ActivityRecorder|\.lifecycle\(/.test(readFileSync(file, 'utf-8'))) {
          offenders.push(rel);
        }
      }
    }
    expect(offenders).toEqual([]);
  });

  it('activity feed: built once, by the composition root, and never written there', () => {
    // The barrel re-exports the class; compose-sandbox.ts constructs the runtime's one feed.
    const BUILDERS = new Set([
      'extensions/execution-sandbox/src/index.ts',
      'packages/wiring/src/compose-sandbox.ts',
    ]);
    const offenders: string[] = [];
    for (const dir of scan) {
      for (const file of walk(dir)) {
        const rel = relative(ROOT, file);
        if (RECORDER_OWNERS.has(rel) || BUILDERS.has(rel)) continue;
        if (/\bActivityFeed\b/.test(readFileSync(file, 'utf-8'))) offenders.push(rel);
      }
    }
    expect(offenders).toEqual([]);
    const compose = readFileSync(join(ROOT, 'packages/wiring/src/compose-sandbox.ts'), 'utf-8');
    expect(compose.match(/new ActivityFeed\(/g)?.length).toBe(1);
    // Recording means `.record(` on the feed or a lifecycle call; the root does neither.
    expect(compose).not.toMatch(/(?:activity|feed)\??\.(record|lifecycle)\(/i);
  });

  it('inspect.ts reaches the provider only through a read lease (exec, readFile)', () => {
    const inspect = readFileSync(
      join(ROOT, 'extensions/execution-sandbox/src/inspect.ts'),
      'utf-8',
    );
    const code = inspect
      .split('\n')
      .filter((l) => !l.trim().startsWith('//'))
      .join('\n');
    // A row's `provider` name is data; a provider object is never named.
    expect(code).not.toMatch(/(?<!row\.)\bprovider\b/i);
    expect(code).not.toMatch(/writeFile|\.create\(|\.destroy\(|\.snapshot\(|\.restore\(/);
    expect([...code.matchAll(/box\.(\w+)\(/g)].map((m) => m[1]).sort()).toEqual([
      'exec',
      'exec',
      'exec',
      'readFile',
    ]);
    const lease = readFileSync(
      join(ROOT, 'extensions/execution-sandbox/src/read-lease.ts'),
      'utf-8',
    );
    expect([...lease.matchAll(/provider\.(\w+)\(/g)].map((m) => m[1]).sort()).toEqual([
      'exec',
      'readFile',
    ]);
  });
});
