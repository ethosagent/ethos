// P4: a landing is a tool call on a goal's behalf, never a new power: the grant gate answers first,
// only `git_push` and `git_merge` by name run, and the session is the goal's own (`goal:<id>:land`).
// Enforcer: `createLandCaller`; the session shape is `LAND_SESSION`.

import type { BeforeToolCallPayload, ToolContext, ToolResult } from '@ethosagent/types';
import { describe, expect, it } from 'vitest';
import { createLandCaller, LAND_SESSION } from '../mission-land-caller';

const ARGS = { remote: '/srv/app.git', branch: 'mission/g1', sha: 'a'.repeat(40) };

function rig(o: { gateError?: string; result?: ToolResult; noTool?: boolean } = {}) {
  const gated: BeforeToolCallPayload[] = [];
  const ran: Array<{ name: string; args: unknown; ctx: ToolContext }> = [];
  const call = createLandCaller({
    tools: () =>
      o.noTool === true
        ? []
        : (['git_push', 'git_merge'].map((name) => ({
            name,
            execute: async (args: unknown, ctx: ToolContext) => {
              ran.push({ name, args, ctx });
              return o.result ?? { ok: true as const, value: 'done' };
            },
          })) as never),
    gate: async (payload) => {
      gated.push(payload);
      return o.gateError === undefined ? {} : { error: o.gateError };
    },
    personalityOf: async () => 'engineer',
    workingDir: '/data',
  });
  return { call, gated, ran };
}

describe('createLandCaller', () => {
  it('gates first, then runs the named tool in the goal land session', async () => {
    const r = rig();
    expect(await r.call('m1', 'g1', 'git_push', ARGS)).toEqual({ ok: true });
    expect(r.gated).toHaveLength(1);
    expect(r.gated[0]).toMatchObject({
      sessionId: 'goal:g1:land',
      toolName: 'git_push',
      args: ARGS,
      personalityId: 'engineer',
    });
    expect(r.ran).toHaveLength(1);
    expect(r.ran[0]?.ctx).toMatchObject({
      sessionKey: 'goal:g1:land',
      roomAudience: 'private',
      initiator: 'system',
      personalityId: 'engineer',
    });
    expect(LAND_SESSION.test('goal:g1:land')).toBe(true);
    expect(LAND_SESSION.test('goal:g1:2')).toBe(false);
    expect(LAND_SESSION.test('goal:g1:land:x')).toBe(false);
  });

  it('a gate refusal runs nothing and answers its code', async () => {
    const r = rig({ gateError: 'above_level: git_merge needs level 2' });
    expect(await r.call('m1', 'g1', 'git_merge', ARGS)).toEqual({ ok: false, code: 'above_level' });
    expect(r.ran).toEqual([]);
  });

  it('a tool refusal answers the code before the colon, or the tool code', async () => {
    const ci = rig({
      result: { ok: false, code: 'execution_failed', error: 'ci_not_green: CI is pending' },
    });
    expect(await ci.call('m1', 'g1', 'git_merge', ARGS)).toEqual({
      ok: false,
      code: 'ci_not_green',
      detail: 'pending',
    });
    const red = rig({
      result: { ok: false, code: 'execution_failed', error: 'ci_not_green: CI is red for abc' },
    });
    expect(await red.call('m1', 'g1', 'git_merge', ARGS)).toEqual({
      ok: false,
      code: 'ci_not_green',
      detail: 'red',
    });
    const plain = rig({
      result: { ok: false, code: 'execution_failed', error: 'Remote Unreadable!' },
    });
    expect(await plain.call('m1', 'g1', 'git_push', ARGS)).toEqual({
      ok: false,
      code: 'execution_failed',
    });
  });

  it('the real ledger refusal of git_merge and git_push (no colon) answers ledger_in_flight (M2)', async () => {
    // The shape `merge.ts` (`refusal(`ledger_${status}`)`) and `git.ts` return: code not_available,
    // the status as the whole error text. `MissionLander` (`act/land.ts` IN_PROGRESS) matches the code.
    for (const tool of ['git_merge', 'git_push'] as const) {
      const r = rig({
        result: { ok: false, code: 'not_available', error: 'ledger_in_flight' },
      });
      expect(await r.call('m1', 'g1', tool, ARGS)).toEqual({
        ok: false,
        code: 'ledger_in_flight',
      });
    }
  });

  it('a tool that is not registered is not_available and is never gated', async () => {
    const r = rig({ noTool: true });
    expect(await r.call('m1', 'g1', 'git_push', ARGS)).toEqual({
      ok: false,
      code: 'not_available',
    });
    expect(r.gated).toEqual([]);
  });
});
