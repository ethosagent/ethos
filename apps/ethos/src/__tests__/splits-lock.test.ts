import { access, readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { checkSplitLock } from '@ethosagent/eval-harness';
import { describe, expect, it } from 'vitest';
import { parse as parseYaml } from 'yaml';
import { z } from 'zod';

const ROOT = join(import.meta.dirname, '..', '..', '..', '..');

async function discoverCommittedTaskIds(): Promise<string[]> {
  const suitesRoot = join(ROOT, 'evals', 'suites');
  const ids: string[] = [];

  const TaskIdDoc = z.object({ id: z.string() });

  async function walk(dir: string): Promise<void> {
    try {
      await access(dir);
    } catch {
      return;
    }
    const entries = await readdir(dir, { withFileTypes: true });
    for (const ent of entries) {
      const p = join(dir, ent.name);
      if (ent.isDirectory()) {
        await walk(p);
      } else if (ent.name === 'task.yaml') {
        const content = await readFile(p, 'utf-8');
        const doc = TaskIdDoc.safeParse(parseYaml(content));
        // A task.yaml without a readable id must fail the gate, not drop out of it.
        if (!doc.success) throw new Error(`${p}: task.yaml has no string id`);
        ids.push(doc.data.id);
      }
    }
  }

  await walk(suitesRoot);
  return ids;
}

describe('evals/splits.lock.json', () => {
  it('matches committed suite task ids', async () => {
    const discoveredIds = await discoverCommittedTaskIds();
    const lockSrc = await readFile(join(ROOT, 'evals', 'splits.lock.json'), 'utf-8');
    const lockParsed = z.record(z.string(), z.string()).safeParse(JSON.parse(lockSrc));
    expect(lockParsed.success).toBe(true);
    if (!lockParsed.success) return;
    expect(checkSplitLock(discoveredIds, lockParsed.data)).toEqual([]);
  });
});
