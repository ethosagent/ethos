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

/** Every `src` directory under `dir`, nested packages included (`packages/safety/*`, ...). */
function srcDirs(dir: string): string[] {
  let entries: import('node:fs').Dirent[];
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return [];
  }
  const out: string[] = [];
  for (const e of entries) {
    if (!e.isDirectory() || ['node_modules', 'dist', '.git', '__tests__'].includes(e.name))
      continue;
    const p = join(dir, e.name);
    if (e.name === 'src') out.push(p);
    else out.push(...srcDirs(p));
  }
  return out;
}

/** Non-test sources of every extension, package and app, at any depth. */
function scanned(): string[] {
  return ['extensions', 'packages', 'apps'].flatMap((g) => srcDirs(join(ROOT, g))).flatMap(sources);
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

  it('scans nested packages too (packages/safety/*/src is in the scan)', () => {
    expect(scanned().some((f) => f.includes(join('packages', 'safety')))).toBe(true);
  });

  it('the port declaration names updateMission exactly twice: the method and its omission from the consumer view', () => {
    const text = readFileSync(join(ROOT, 'packages/types/src/mission.ts'), 'utf8');
    expect(text.match(/\bupdateMission\b/g)).toHaveLength(2);
    expect(text).toMatch(/updateMission\(\n/);
    expect(text).toMatch(/\| 'updateMission'\n\s+\| 'appendEvent'\n\s+\| 'atomic'\n\s+\| 'close'/);
  });

  it('action writers are named only by the ledger, and reservation writers only by the budget', () => {
    const storeSide = (f: string) =>
      f.startsWith('extensions/mission-store/') ||
      f === 'packages/types/src/mission.ts' ||
      f === `${RUNNER}/store-view.ts`;
    expect(
      mentions(
        '(?:recordActionIntent|settleAction|markUndone|bumpReconcile|heartbeatAction)',
        (f) => storeSide(f) || f === `${RUNNER}/act/action-ledger.ts`,
      ),
    ).toEqual([]);
    expect(
      mentions(
        '(?:reserveBudget|settleReservation|releaseReservation)',
        (f) => storeSide(f) || f === `${RUNNER}/act/budget.ts`,
      ),
    ).toEqual([]);
  }, 120_000);

  it('applyCharter is mentioned only by the machine and the charter service', () => {
    expect(mentions('applyCharter', () => false)).toEqual([
      `${RUNNER}/charter-service.ts`,
      `${RUNNER}/state-machine.ts`,
    ]);
  });
});
