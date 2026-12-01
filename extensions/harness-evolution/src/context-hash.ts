// `contextHash` (plan 05 D17): scores are comparable only under an equal hash.
// Pure; pinned by `__tests__/context-hash.test.ts`.

import { sha256Hex } from './manifest';
import type { EvalSplit, EvalSuiteRef } from './types';

export interface ContextParts {
  /** `dry` (default) or `sandbox` (D9). */
  evalMode: string;
  scorerVersion?: string;
  /** Resolved model ids of the personality's roles. */
  modelIds?: readonly string[];
  playbookHash?: string;
  skillLockStateHash?: string;
}

function hashOf(suiteVersion: string, split: EvalSplit, parts: ContextParts): string {
  return sha256Hex(
    JSON.stringify([
      suiteVersion,
      split,
      parts.evalMode,
      parts.scorerVersion ?? '-',
      [...(parts.modelIds ?? [])].sort(),
      parts.playbookHash ?? '-',
      parts.skillLockStateHash ?? '-',
    ]),
  );
}

export function contextHash(suite: EvalSuiteRef, split: EvalSplit, parts: ContextParts): string {
  return hashOf(suite.version, split, parts);
}

/** Both splits' hashes for one suite version: the one place a caller names a split (climb and send). */
export function contextHashes(
  suiteVersion: string,
  parts: ContextParts,
): { train: string; heldout: string } {
  return {
    train: hashOf(suiteVersion, 'train', parts),
    heldout: hashOf(suiteVersion, 'heldout', parts),
  };
}
