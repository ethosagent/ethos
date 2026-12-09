// Task 2.1: irreversible classes need level 4 AND a hardline_allowed entry with a cap
// (enforcer: grantCovers; D12).
import type { MissionGrant } from '@ethosagent/types';
import { describe, expect, it } from 'vitest';
import { grantCovers, irreversibleClassOf } from '../act/grant-gate';

const none: MissionGrant = {};
const capped: MissionGrant = { hardline_allowed: [{ class: 'payment', max_usd: 10 }] };
const pay = (usd: number | undefined) => ({ class: 'payment', target: 'x', usd }) as const;

describe('irreversible classes', () => {
  it('payment at level 4 without hardline_allowed is irreversible_not_granted', () => {
    expect(grantCovers(none, 4, pay(1))).toEqual({ ok: false, code: 'irreversible_not_granted' });
  });
  it('a different class named does not cover it', () => {
    const g: MissionGrant = { hardline_allowed: [{ class: 'dns_change', max_usd: 10 }] };
    expect(grantCovers(g, 4, pay(1))).toEqual({ ok: false, code: 'irreversible_not_granted' });
  });
  it('is allowed at exactly the cap and refused over it', () => {
    expect(grantCovers(capped, 4, pay(10))).toEqual({ ok: true });
    expect(grantCovers(capped, 4, pay(10.01))).toEqual({ ok: false, code: 'over_cap' });
  });
  it('a payment with no amount cannot be shown to be under the cap', () => {
    expect(grantCovers(capped, 4, pay(undefined))).toEqual({ ok: false, code: 'over_cap' });
  });
  it('is above_level below level 4 even when named', () => {
    expect(grantCovers(capped, 3, pay(1))).toEqual({ ok: false, code: 'above_level' });
  });
  it('an outbound message with no amount is allowed when named', () => {
    const g: MissionGrant = { hardline_allowed: [{ class: 'outbound_message', max_usd: 1 }] };
    expect(grantCovers(g, 4, { class: 'outbound_message', target: 'x' })).toEqual({ ok: true });
  });
  it('irreversibleClassOf names exactly the five', () => {
    for (const c of [
      'payment',
      'outbound_message',
      'delete_unowned',
      'domain_purchase',
      'dns_change',
    ] as const) {
      expect(irreversibleClassOf(c)).toBe(c);
    }
    expect(irreversibleClassOf('pr_open')).toBeNull();
    expect(irreversibleClassOf('spend')).toBeNull();
  });
});

// Taint is not decided here: core passes no run taint into before_tool_call, so the tools refuse
// `tainted_context` themselves (`refuseIfTainted`; `extensions/tools-missions/src/__tests__/mission-taint.test.ts`).
