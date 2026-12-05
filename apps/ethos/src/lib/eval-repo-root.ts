import { access } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { EthosError } from '@ethosagent/types';

/** Walk parents until `evals/splits.lock.json` exists (same root `ethos eval validate` uses). */
export async function findEvalRepoRoot(startDir: string): Promise<string> {
  let dir = startDir;
  for (;;) {
    const lockPath = join(dir, 'evals', 'splits.lock.json');
    try {
      await access(lockPath);
      return dir;
    } catch {
      const parent = dirname(dir);
      if (parent === dir) {
        throw new EthosError({
          code: 'FILE_NOT_FOUND',
          cause: `Could not find evals/splits.lock.json walking up from ${startDir}`,
          action: 'Run from an Ethos repository checkout that contains evals/splits.lock.json.',
        });
      }
      dir = parent;
    }
  }
}
