// I-20 — BUILTIN_PERSONALITIES is a literal (claw-migrate must not import the
// personalities extension), so this test pins it to the directories that
// actually ship. Raw node:fs is fine here: the test reads the repo, not
// ~/.ethos, and apps/ethos/src/__tests__/no-raw-fs.test.ts skips __tests__.

import { mkdir, mkdtemp, readdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { FsStorage } from '@ethosagent/storage-fs';
import { describe, expect, it } from 'vitest';
import { BUILTIN_PERSONALITIES, ClawMigrator } from '../index';

const DATA_DIR = fileURLToPath(new URL('../../../personalities/data', import.meta.url));

describe('BUILTIN_PERSONALITIES', () => {
  it('equals the non-archived dirs under extensions/personalities/data', async () => {
    const entries = await readdir(DATA_DIR, { withFileTypes: true });
    const shipped = entries
      .filter((e) => e.isDirectory() && e.name !== 'archived')
      .map((e) => e.name)
      .sort();
    expect([...BUILTIN_PERSONALITIES].sort()).toEqual(shipped);
  });

  it('a source config naming coach migrates to "migrated" when SOUL.md exists', async () => {
    const root = await mkdtemp(join(tmpdir(), 'claw-builtin-'));
    const source = join(root, 'openclaw');
    await mkdir(source, { recursive: true });
    await writeFile(join(source, 'config.yaml'), 'personality: coach\n');
    await writeFile(join(source, 'SOUL.md'), '# Coach\n');

    const plan = await new ClawMigrator({
      source,
      target: join(root, 'ethos'),
      storage: new FsStorage(),
    }).plan();
    expect(plan.personality.requested).toBe('coach');
    expect(plan.personality.resolved).toBe('migrated');
    expect(plan.personality.becomesMigrated).toBe(true);
  });

  it('a custom personality with no SOUL.md falls back to researcher, not "migrated"', async () => {
    const root = await mkdtemp(join(tmpdir(), 'claw-builtin-'));
    const source = join(root, 'openclaw');
    await mkdir(source, { recursive: true });
    await writeFile(join(source, 'config.yaml'), 'personality: coach\n');

    const plan = await new ClawMigrator({
      source,
      target: join(root, 'ethos'),
      storage: new FsStorage(),
    }).plan();
    expect(plan.personality.requested).toBe('coach');
    expect(plan.personality.resolved).toBe('researcher');
    expect(plan.personality.becomesMigrated).toBe(false);
  });
});
