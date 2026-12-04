import { access, readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { checkSplitLock } from '@ethosagent/eval-harness';
import { describe, expect, it } from 'vitest';
import { parse as parseYaml } from 'yaml';
import { z } from 'zod';

const ROOT = join(import.meta.dirname, '..', '..', '..', '..');

/** task.yaml reads in flight at once; the bank has ~940, so serial reads blow the test timeout under load. */
const READ_CONCURRENCY = 64;

const TaskIdDoc = z.object({ id: z.string() });

async function discoverCommittedTaskIds(): Promise<string[]> {
  const suitesRoot = join(ROOT, 'evals', 'suites');
  try {
    await access(suitesRoot);
  } catch {
    return [];
  }
  const entries = await readdir(suitesRoot, { recursive: true, withFileTypes: true });
  const paths = entries
    .filter((ent) => ent.isFile() && ent.name === 'task.yaml')
    .map((ent) => join(ent.parentPath, ent.name))
    .sort();

  const ids: string[] = [];
  for (let i = 0; i < paths.length; i += READ_CONCURRENCY) {
    const batch = paths.slice(i, i + READ_CONCURRENCY);
    const batchIds = await Promise.all(
      batch.map(async (p) => {
        const doc = TaskIdDoc.safeParse(parseYaml(await readFile(p, 'utf-8')));
        // A task.yaml without a readable id must fail the gate, not drop out of it.
        if (!doc.success) throw new Error(`${p}: task.yaml has no string id`);
        return doc.data.id;
      }),
    );
    ids.push(...batchIds);
  }
  return ids;
}

describe('evals/splits.lock.json', () => {
  it('matches committed suite task ids', { timeout: 60_000 }, async () => {
    const discoveredIds = await discoverCommittedTaskIds();
    const lockSrc = await readFile(join(ROOT, 'evals', 'splits.lock.json'), 'utf-8');
    const lockParsed = z.record(z.string(), z.string()).safeParse(JSON.parse(lockSrc));
    expect(lockParsed.success).toBe(true);
    if (!lockParsed.success) return;
    expect(checkSplitLock(discoveredIds, lockParsed.data)).toEqual([]);
  });
});
