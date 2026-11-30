import { describe, expect, it } from 'vitest';
import { retentionFor } from '../retention';

const H = 3_600_000;
const at = 1_000_000;

describe('retentionFor (plan 08 S10)', () => {
  it('goal completed → keep (idle reaper hibernates), destroy at retainHours', () => {
    expect(retentionFor({ kind: 'goals', status: 'completed', retainHours: 24, at })).toEqual({
      action: 'keep',
      destroyAt: at + 24 * H,
    });
  });
  it.each(['exhausted', 'failed'] as const)(
    'goal %s → hibernate now, destroy at retainHours',
    (status) => {
      expect(retentionFor({ kind: 'goals', status, retainHours: 24, at })).toEqual({
        action: 'hibernate',
        destroyAt: at + 24 * H,
      });
    },
  );
  it.each(['cancelled', 'interrupted'] as const)(
    'goal %s → hibernate now, destroy at retainHours × 7',
    (status) => {
      expect(retentionFor({ kind: 'goals', status, retainHours: 24, at })).toEqual({
        action: 'hibernate',
        destroyAt: at + 24 * 7 * H,
      });
    },
  );
  it.each(['completed', 'exhausted', 'failed', 'cancelled', 'interrupted'] as const)(
    'retainHours 0 → goal %s is destroyed now',
    (status) => {
      expect(retentionFor({ kind: 'goals', status, retainHours: 0, at })).toEqual({
        action: 'destroy',
        destroyAt: at,
      });
    },
  );
  it.each(['chat', 'jobs'] as const)('%s → destroy retainHours after the last exec', (kind) => {
    expect(retentionFor({ kind, status: 'last-exec', retainHours: 24, at })).toEqual({
      action: 'keep',
      destroyAt: at + 24 * H,
    });
    expect(retentionFor({ kind, status: 'last-exec', retainHours: 0, at })).toEqual({
      action: 'destroy',
      destroyAt: at,
    });
  });
  it('eval with no case end (lab, evolve) → destroy retainHours after the last exec', () => {
    expect(retentionFor({ kind: 'evals', status: 'last-exec', retainHours: 24, at })).toEqual({
      action: 'keep',
      destroyAt: at + 24 * H,
    });
  });
  it('eval → destroy at case end', () => {
    expect(retentionFor({ kind: 'evals', status: 'case-end', retainHours: 24, at })).toEqual({
      action: 'destroy',
      destroyAt: at,
    });
  });
});
