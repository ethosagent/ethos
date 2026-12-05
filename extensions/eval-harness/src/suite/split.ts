import { createHash } from 'node:crypto';

export type EvalSplit = 'train' | 'heldout';

/** D7 — frozen formula; lock file in B2 must match this. */
export function splitOf(taskId: string): EvalSplit {
  const digest = createHash('sha256').update(`ethos-eval-split-v1\0${taskId}`).digest();
  const first = digest.at(0);
  if (first === undefined) return 'train';
  return first < 77 ? 'heldout' : 'train';
}

export function mergeSplitLock(
  taskIds: readonly string[],
  lock: Record<string, string>,
): Record<string, string> {
  const merged = { ...lock };
  for (const id of taskIds) {
    if (merged[id] === undefined) {
      merged[id] = splitOf(id);
    }
  }
  return merged;
}

export function checkSplitLock(taskIds: readonly string[], lock: Record<string, string>): string[] {
  const errors: string[] = [];
  const known = new Set(taskIds);

  for (const [id, value] of Object.entries(lock)) {
    if (!known.has(id)) {
      errors.push(`${id}: task removed: retire it by id, never reuse`);
      continue;
    }
    const expected = splitOf(id);
    if (value !== expected) {
      errors.push(`${id}: splits.lock.json has "${value}" but splitOf gives "${expected}"`);
    }
  }

  for (const id of taskIds) {
    if (lock[id] === undefined) {
      errors.push(`${id}: missing from splits.lock.json (run ethos eval validate --write-lock)`);
    }
  }

  return errors;
}
