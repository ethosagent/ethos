import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const ROOT = join(__dirname, '..', '..', '..', '..');
const SRC = join(ROOT, 'extensions', 'mission-runner', 'src');

function sources(dir: string): string[] {
  const out: string[] = [];
  let entries: import('node:fs').Dirent[];
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const e of entries) {
    if (['__tests__', 'node_modules', 'dist'].includes(e.name)) continue;
    const p = join(dir, e.name);
    if (e.isDirectory()) out.push(...sources(p));
    else if (/\.tsx?$/.test(e.name) && !/\.test\.tsx?$/.test(e.name)) out.push(p);
  }
  return out;
}

/** Non-test sources of the runner, the composition root and every app. */
function scanned(): string[] {
  const apps = readdirSync(join(ROOT, 'apps'), { withFileTypes: true })
    .filter((e) => e.isDirectory())
    .map((e) => join(ROOT, 'apps', e.name, 'src'));
  return [SRC, join(ROOT, 'packages', 'wiring', 'src'), ...apps].flatMap(sources);
}

/** Files that mention the IDENTIFIER (a call, a reference, a destructuring or a string key all count). */
const mentions = (identifier: string): string[] =>
  scanned()
    .filter((f) => new RegExp(`\\b${identifier}\\b`).test(readFileSync(f, 'utf8')))
    .map((f) => f.slice(ROOT.length + 1))
    .sort();

const RUNNER = 'extensions/mission-runner/src';

describe('single owner of mission state', () => {
  it('only state-machine.ts mentions updateMission outside the store package', () => {
    expect(mentions('updateMission')).toEqual([`${RUNNER}/state-machine.ts`]);
  });

  it('applyCharter is mentioned only by the machine and the charter service', () => {
    expect(mentions('applyCharter')).toEqual([
      `${RUNNER}/charter-service.ts`,
      `${RUNNER}/state-machine.ts`,
    ]);
  });
});
