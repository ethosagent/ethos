import { createHash } from 'node:crypto';

export type EvalSplit = 'train' | 'heldout';

/** D7 — frozen formula; lock file in B2 must match this. */
export function splitOf(taskId: string): EvalSplit {
  const digest = createHash('sha256').update(`ethos-eval-split-v1\0${taskId}`).digest();
  const first = digest.at(0);
  if (first === undefined) return 'train';
  return first < 77 ? 'heldout' : 'train';
}
