import type { LockPayload } from '@ethosagent/types';
import type { GoalVerifyResult } from '../verifier-port';

export async function waitFor(cond: () => boolean, what: string): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < 3000) {
    if (cond()) return;
    await new Promise((r) => setTimeout(r, 5));
  }
  throw new Error(`timed out waiting for ${what}`);
}

export const PAYLOAD: LockPayload = {
  v: 1,
  goalId: 'x',
  goalTextSha256: 'h',
  spec: {
    version: 1,
    checks: [
      {
        id: 'c1',
        kind: 'command',
        description: 'build prints ok',
        run: 'pnpm build',
        stdout: { op: 'contains', value: 'ok' },
      },
    ],
    rubric: [{ id: 'r1', description: 'readable', weight: 1, evidence: ['diff'] }],
    threshold: 0.8,
  },
  lockedFiles: [],
  baseline: { gitHead: null, manifestSha256: 'm' },
  sandbox: { image: 'img', imagesByDriver: {} },
  judge: { panel: [] },
  tier: 'T0',
};

export const converged = (level: 'verified' | 'verified_host' = 'verified'): GoalVerifyResult => ({
  score: 1,
  perCriterion: [{ id: 'c1', pass: true, evidence: 'ok', method: 'sandbox', status: 'pass' }],
  lockSha256: 's',
  flags: [],
  decision: 'converged',
  verification: level,
  level,
});

export const retry = (): GoalVerifyResult => ({
  score: 1,
  perCriterion: [
    {
      id: 'c1',
      pass: false,
      evidence: 'exit code 1, expected 0',
      gap: 'build prints ok: exit code 1, expected 0\nTAIL-OF-OUTPUT boom',
      method: 'sandbox',
      status: 'fail',
      evidenceIds: ['ev_stdout1'],
    },
    {
      id: 'r1',
      pass: false,
      evidence: 'j1: yes\nj0: no',
      method: 'panel',
      status: 'contested',
      evidenceIds: ['ev_judge1'],
    },
  ],
  lockSha256: 's',
  flags: [],
  decision: 'retry',
});

export const review = (reason: string, flags: string[] = []): GoalVerifyResult => ({
  score: 0,
  perCriterion: [],
  lockSha256: 's',
  flags,
  decision: 'review',
  reviewReason: reason,
});
