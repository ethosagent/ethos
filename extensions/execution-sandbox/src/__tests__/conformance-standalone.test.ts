// Plan 08 Task 3.3: `@ethosagent/execution-sandbox/conformance` is runnable by a plugin with no
// Ethos host. The kit's own imports are `@ethosagent/types`, vitest, node built-ins and files of
// this package; following those files, every other package reached is one this package lists in
// its runtime `dependencies` (so it installs with the kit). Nothing reaches wiring, config, core
// or an app. The exported signature is pinned so a plugin's test file keeps compiling.

import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import type { SandboxProvider } from '@ethosagent/types';
import { describe, expect, expectTypeOf, it } from 'vitest';
import {
  type ConformanceOptions,
  runSandboxProviderConformance,
  sandboxProviderConformanceCases,
} from '../conformance';

const SRC = join(import.meta.dirname, '..');
const PKG = JSON.parse(readFileSync(join(SRC, '..', 'package.json'), 'utf-8')) as {
  exports: Record<string, { import: string }>;
  dependencies: Record<string, string>;
};

function specifiers(file: string): string[] {
  const src = readFileSync(file, 'utf-8');
  return [...src.matchAll(/^\s*(?:import|export)\b[^'"]*?from\s+['"]([^'"]+)['"]/gm)].map(
    (m) => m[1] ?? '',
  );
}

/** Every bare specifier reached from `entry` through this package's relative imports. */
function closure(entry: string): { files: string[]; bare: Set<string> } {
  const seen = new Set<string>();
  const bare = new Set<string>();
  const queue = [entry];
  while (queue.length > 0) {
    const file = queue.pop() ?? '';
    if (seen.has(file)) continue;
    seen.add(file);
    for (const s of specifiers(file)) {
      if (s.startsWith('.')) queue.push(`${resolve(dirname(file), s)}.ts`);
      else bare.add(s);
    }
  }
  return { files: [...seen], bare };
}

describe('the contract kit runs standalone (plan 08 Task 3.3)', () => {
  const entry = join(SRC, 'conformance.ts');

  it('is the package export ./conformance', () => {
    expect(PKG.exports['./conformance']?.import).toBe('./src/conformance.ts');
  });

  it('imports only @ethosagent/types, vitest, node built-ins and its own files directly', () => {
    const direct = specifiers(entry).filter((s) => !s.startsWith('.'));
    expect(
      direct.every((s) => s === '@ethosagent/types' || s === 'vitest' || s.startsWith('node:')),
    ).toBe(true);
  });

  it('reaches no host package: every package in its closure ships as a runtime dependency', () => {
    const { files, bare } = closure(entry);
    expect(files.every((f) => f.startsWith(SRC) && !f.includes('__tests__'))).toBe(true);
    const packages = [...bare].filter((s) => !s.startsWith('node:') && s !== 'vitest');
    for (const p of packages) expect(Object.keys(PKG.dependencies), p).toContain(p);
    for (const host of ['@ethosagent/wiring', '@ethosagent/config', '@ethosagent/core']) {
      expect(packages).not.toContain(host);
    }
  });

  it('keeps its published signature', () => {
    expectTypeOf(runSandboxProviderConformance).parameters.toEqualTypeOf<
      [() => SandboxProvider | Promise<SandboxProvider>, ConformanceOptions, string?]
    >();
    expectTypeOf(sandboxProviderConformanceCases).parameters.toEqualTypeOf<
      [() => SandboxProvider | Promise<SandboxProvider>, ConformanceOptions]
    >();
    expectTypeOf<ConformanceOptions>().toHaveProperty('live');
  });
});
