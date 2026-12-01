import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

// Plan 05 Task G2: fast structural sweeps over source text. Each pins a guarantee that has no runtime
// seam to test (an absence, a registry of rows, a docs row).

const SRC = join(__dirname, '..');
const PKG = join(SRC, '..');
const ROOT = join(PKG, '..', '..');
const read = (rel: string): string => readFileSync(join(ROOT, rel), 'utf8');
const sources = (dir: string): string[] =>
  readdirSync(dir)
    .filter((f) => f.endsWith('.ts'))
    .map((f) => join(dir, f));
/** Source without line and block comments, so prose that names a symbol does not trip a sweep. */
const code = (text: string): string =>
  text
    .split('\n')
    .filter((l) => !/^\s*(\/\/|\*|\/\*)/.test(l))
    .join('\n');

describe('G2 structural sweeps', () => {
  it('sqlite is imported only by the archive', () => {
    const importers = sources(SRC)
      .filter((f) => /from '@ethosagent\/sqlite'/.test(readFileSync(f, 'utf8')))
      .map((f) => f.slice(SRC.length + 1));
    // eval-store.ts only takes the `Database` TYPE; store.ts constructs it over its own connection.
    expect(importers.sort()).toEqual(['eval-store.ts', 'run-suite.ts', 'store.ts']);
  });

  it('no module of the engine or the harness composition runs an AgentLoop', () => {
    // The census (packages/core/src/__tests__/audience-census.test.ts) counts every production site;
    // this names the files of plan 05 so a new site here fails with a pointer.
    const files = [
      ...sources(SRC),
      ...[
        'harness',
        'harness-views',
        'harness-promote',
        'harness-inbox',
        'harness-gc',
        'evolution',
      ].map((n) => join(ROOT, 'packages/wiring/src', `${n}.ts`)),
      join(ROOT, 'apps/ethos/src/commands/harness.ts'),
      join(ROOT, 'apps/web-api/src/services/evolution.service.ts'),
    ];
    const offenders = files.filter((f) =>
      /[lL]oop\.run\(|\bsessionKey\b/.test(code(readFileSync(f, 'utf8'))),
    );
    expect(offenders).toEqual([]);
  });

  it('every evolution.* key has a row in the config.yaml reference', () => {
    const keys = [
      ...read('packages/config/src/config-types-evolution.ts').matchAll(
        /^ \*\s+(evolution\.[\w.]+):/gm,
      ),
    ].map((m) => m[1] as string);
    expect(keys.length).toBeGreaterThanOrEqual(16);
    const page = read('docs/content/using/reference/config-yaml/learning.md');
    expect(keys.filter((k) => !page.includes(`| \`${k}\` |`))).toEqual([]);
  });

  it('every evolution.* key but personalities has a Settings control (evolution-config-controls.test.ts owns the detail)', () => {
    const test = read('apps/web/src/pages/settings/__tests__/evolution-config-controls.test.ts');
    for (const k of [
      'enabled',
      'evalMode',
      'maxGenerations',
      'heldout.minVerifiedShare',
      'heldout.maxCostRatio',
    ]) {
      expect(test).toContain(`'${k}'`);
    }
  });

  it('every README Enforcement-map row names an existing file, a symbol substring in it, and a test file that contains test cases', () => {
    const readme = readFileSync(join(PKG, 'README.md'), 'utf8');
    const rows = [...readme.matchAll(/^\| (.+?) \| `([^`]+)` \| `([^`]+)` \| `([^`]+)` \|$/gm)];
    expect(rows.length).toBeGreaterThanOrEqual(15);
    const problems: string[] = [];
    for (const [, guarantee, file, symbol, test] of rows as RegExpMatchArray[]) {
      const f = join(ROOT, file ?? '');
      const t = join(ROOT, test ?? '');
      if (!existsSync(f)) problems.push(`${guarantee}: enforcer ${file} missing`);
      else if (!readFileSync(f, 'utf8').includes(symbol ?? ''))
        problems.push(`${guarantee}: ${symbol} not in ${file}`);
      if (!existsSync(t)) problems.push(`${guarantee}: test ${test} missing`);
      else if (!/\b(it|test)(\.each)?\(/.test(readFileSync(t, 'utf8')))
        problems.push(`${guarantee}: ${test} has no tests`);
    }
    expect(problems).toEqual([]);
  });
});
