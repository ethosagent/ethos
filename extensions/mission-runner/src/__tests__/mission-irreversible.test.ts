// Task 2.1: irreversible classes need level 4 AND a hardline_allowed entry with a cap
// (enforcer: grantCovers; D12).
import type { MissionGrant } from '@ethosagent/types';
import { describe, expect, it } from 'vitest';
import { decideMissionCall, grantCovers, irreversibleClassOf } from '../act/grant-gate';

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

// MSN-003 / D12: a tainted run is refused tainted_context for every irreversible class, a paid
// service_create (judged as payment) included. Enforcer: decideMissionCall (act/grant-gate.ts).
describe('decideMissionCall taint refusal', () => {
  const grant: MissionGrant = {
    services: ['*'],
    hardline_allowed: [
      { class: 'payment', max_usd: 10 },
      { class: 'outbound_message', max_usd: 1 },
    ],
  };
  const meta = {
    paid: {
      effect: 'class',
      classOf: (a: Record<string, unknown>) => ({
        class: 'service_create',
        target: 'service:db',
        usd: a.usd as number,
      }),
    },
    msg: { effect: 'class', classOf: () => ({ class: 'outbound_message', target: 'x' }) },
    free: {
      effect: 'class',
      classOf: () => ({ class: 'service_create', target: 'service:db', usd: 0 }),
    },
  } as never;
  const run = (tool: string, args: unknown, tainted: boolean) =>
    decideMissionCall(
      {
        sessionMission: () => 'm1',
        guard: {
          check: async () => ({ ok: true, mission: { level: 4 }, charter: { grant } }) as never,
        },
        meta,
        tainted: () => tainted,
      },
      { sessionId: 's', toolName: tool, args },
    );

  it.each([
    ['paid', { usd: 5 }],
    ['msg', {}],
  ])(
    '%s is refused tainted_context in a tainted run and allowed in a clean one',
    async (tool, args) => {
      expect(await run(tool, args, true)).toMatchObject({
        verdict: 'refuse',
        code: 'tainted_context',
      });
      expect(await run(tool, args, false)).toMatchObject({ verdict: 'allow' });
    },
  );

  it('a free service_create is reversible: allowed even when tainted', async () => {
    expect(await run('free', {}, true)).toMatchObject({ verdict: 'allow' });
  });
});
