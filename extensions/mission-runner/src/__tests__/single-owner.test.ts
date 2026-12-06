import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const ROOT = join(__dirname, '..', '..', '..', '..');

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

/** Non-test sources of every extension, package and app. */
function scanned(): string[] {
  const roots = ['extensions', 'packages', 'apps'].flatMap((group) =>
    readdirSync(join(ROOT, group), { withFileTypes: true })
      .filter((e) => e.isDirectory())
      .map((e) => join(ROOT, group, e.name, 'src')),
  );
  return roots.flatMap(sources);
}

/** Files that mention the IDENTIFIER (a call, a reference, a destructuring or a string key all count). */
const mentions = (identifier: string, allow: (file: string) => boolean): string[] =>
  scanned()
    .filter((f) => new RegExp(`\\b${identifier}\\b`).test(readFileSync(f, 'utf8')))
    .map((f) => f.slice(ROOT.length + 1))
    .filter((f) => !allow(f))
    .sort();

const RUNNER = 'extensions/mission-runner/src';

describe('single owner of mission state', () => {
  it('only the machine, the store package and the port declaration mention updateMission', () => {
    const allowed = (f: string) =>
      f.startsWith('extensions/mission-store/') ||
      f === 'packages/types/src/mission.ts' ||
      f === `${RUNNER}/state-machine.ts`;
    expect(mentions('updateMission', allowed)).toEqual([]);
    expect(
      mentions('updateMission', () => false).filter((f) =>
        f.startsWith('extensions/mission-runner/'),
      ),
    ).toEqual([`${RUNNER}/state-machine.ts`]);
  });

  it('applyCharter is mentioned only by the machine and the charter service', () => {
    expect(mentions('applyCharter', () => false)).toEqual([
      `${RUNNER}/charter-service.ts`,
      `${RUNNER}/state-machine.ts`,
    ]);
  });
});
