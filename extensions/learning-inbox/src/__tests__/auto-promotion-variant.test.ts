// R5 — a variant candidate always needs a human (plan 05 D13). Split from
// `auto-promotion.test.ts` to keep that file under the test-size cap.

import { describe, expect, it } from 'vitest';
import {
  autoPromotionDecision,
  explainAutoPromotion,
  resolveAutoPromotion,
} from '../auto-promotion';

const PID = 'researcher';

describe('R5 variant always needs a human (plan 05 D13)', () => {
  const bools = [undefined, true, false] as const;
  const promotions = [undefined, 'review', 'auto'] as const;
  const approvalModes = [undefined, 'user', 'auto'] as const;

  it('explainAutoPromotion(variant) is review with no knob, whatever the knobs say', () => {
    for (const promotion of promotions) {
      for (const approvalMode of approvalModes) {
        for (const globalAutoApprove of bools) {
          const knobs = { promotion, approvalMode, globalAutoApprove };
          expect(explainAutoPromotion('variant', knobs)).toEqual({ mode: 'review', knob: null });
          expect(resolveAutoPromotion('variant', knobs)).toBe('review');
        }
      }
    }
  });

  it('autoPromotionDecision never promotes a variant: every verdict, mode and scope', () => {
    for (const verdict of ['pass', 'regress', 'incomplete', null] as const) {
      for (const mode of ['auto', 'review'] as const) {
        for (const scope of ['personality', 'shared', undefined] as const) {
          expect(
            autoPromotionDecision({
              candidate: { kind: 'variant', personalityId: PID },
              verdict,
              mode,
              scope,
            }),
          ).toEqual({ promote: false, reason: 'variant: always needs a human' });
        }
      }
    }
  });
});
