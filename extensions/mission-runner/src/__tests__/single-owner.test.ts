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

/**
 * A source names the charter FILE when it holds the `'charter.yaml'` literal or a
 * `missions/${id}/charter.yaml` template. A file-writing verb beside that name makes it a writer.
 * Comments that say "charter.yaml" in prose (no quote, no template) do not count.
 */
const NAMES_CHARTER_FILE =
  /['"]charter\.yaml['"]|missions\/\$\{[^}]*\}\/charter\.yaml|['"]missions\/[^'"\s<]*charter\.yaml/;
const FILE_WRITE_VERB =
  /\b(?:writeAtomic|writeFile(?:Sync)?|appendFile(?:Sync)?|mkdir(?:Sync)?|rename(?:Sync)?|copyFile(?:Sync)?|unlink(?:Sync)?|rm(?:Sync)?|truncate(?:Sync)?|createWriteStream)\b/;

/** Files in `files` that name the charter file AND carry a file-write verb. Pure, so a fixture can drive it. */
const charterWriters = (files: { file: string; text: string }[]): string[] =>
  files
    .filter((f) => NAMES_CHARTER_FILE.test(f.text) && FILE_WRITE_VERB.test(f.text))
    .map((f) => f.file)
    .sort();

describe('single writer of the mission charter file (ADR 0014, G-MSN-CHARTER)', () => {
  it('the scan flags a second writer: fixtures a writer must trip', () => {
    const fixtures = [
      {
        file: 'x/storage-writer.ts',
        text: "await storage.writeAtomic(join(dir, 'missions', id, 'charter.yaml'), yaml);",
      },
      {
        file: 'x/template-writer.ts',
        text: `await writeFile(\`\${dataDir}/missions/\${id}/charter.yaml\`, yaml);`,
      },
      {
        file: 'x/mkdir-writer.ts',
        text: "const p = join(home, 'missions', id, 'charter.yaml'); mkdirSync(dirname(p));",
      },
    ];
    expect(charterWriters(fixtures)).toEqual(fixtures.map((f) => f.file).sort());
  });

  it('the scan passes a reader, a prose mention and a writer of something else', () => {
    expect(
      charterWriters([
        {
          file: 'x/reader.ts',
          text: "await storage.read(join(d, 'missions', id, 'charter.yaml'));",
        },
        {
          file: 'x/prose.ts',
          text: '// the file `missions/<id>/charter.yaml` is written by save\nwriteAtomic(p, y);',
        },
        { file: 'x/other.ts', text: "await storage.writeAtomic(join(d, 'missions.json'), y);" },
      ]),
    ).toEqual([]);
  });

  it('only MissionCharterService writes missions/<id>/charter.yaml', () => {
    const files = scanned().map((file) => ({
      file: file.slice(ROOT.length + 1),
      text: readFileSync(file, 'utf8'),
    }));
    // Not vacuous: the service names the file, so the scan can see it.
    expect(files.filter((f) => NAMES_CHARTER_FILE.test(f.text)).map((f) => f.file)).toContain(
      `${RUNNER}/charter-service.ts`,
    );
    expect(charterWriters(files)).toEqual([`${RUNNER}/charter-service.ts`]);
  }, 120_000);
});
