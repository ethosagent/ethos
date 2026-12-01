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

export function contextHash(suite: EvalSuiteRef, split: EvalSplit, parts: ContextParts): string {
  return sha256Hex(
    JSON.stringify([
      suite.version,
      split,
      parts.evalMode,
      parts.scorerVersion ?? '-',
      [...(parts.modelIds ?? [])].sort(),
      parts.playbookHash ?? '-',
      parts.skillLockStateHash ?? '-',
    ]),
  );
}
