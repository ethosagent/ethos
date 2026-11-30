// Which hibernate mode to ask for (plan 07 D6, D8). Memory only when the
// provider can keep processes AND no exec in this box has carried a secret:
// a memory snapshot would persist process memory that may hold one. Pure.
// Pinned by `__tests__/snapshot-mode.test.ts`.

import type { HibernateMode, SandboxCapabilities } from '@ethosagent/types';

export function chooseSnapshotMode(input: {
  hibernate: SandboxCapabilities['hibernate'];
  secretEpoch: number;
}): HibernateMode | null {
  if (input.hibernate === 'none') return null;
  if (input.hibernate === 'memory' && input.secretEpoch === 0) return 'memory';
  return 'filesystem';
}
