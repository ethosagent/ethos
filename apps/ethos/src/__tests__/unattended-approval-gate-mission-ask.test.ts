// Missions P2 task 2.3a — `wireUnattendedApprovalGate` forwards `missionAsk` to the trusted-turn predicate
// only. A remote-sender turn is judged by `createNoApprovalSurfaceGate`, which has no such option, so the
// seam is never consulted for it.
import { DefaultHookRegistry, DefaultPersonalityRegistry } from '@ethosagent/core';
import { MISSION_ASKED_PREFIX } from '@ethosagent/types';
import type { MissionAsk } from '@ethosagent/wiring';
import { describe, expect, it, vi } from 'vitest';
import {
  unattendedApprovalRejection,
  wireUnattendedApprovalGate,
} from '../unattended-approval-gate';

function setup(remote: boolean, missionAsk: MissionAsk) {
  const hooks = new DefaultHookRegistry();
  const personalities = new DefaultPersonalityRegistry();
  personalities.define({ id: 'p', name: 'P' });
  wireUnattendedApprovalGate(hooks, {
    personalities,
    getProvider: async () => {
      throw new Error('no reviewer');
    },
    model: 'm',
    allowUnattendedDangerousTools: false,
    isRemoteSenderTurn: () => remote,
    executionPostureFor: () => undefined,
    usageMeter: { meter: (p) => p },
    missionAsk,
  });
  return (toolName: string) =>
    hooks.fireModifying('before_tool_call', {
      sessionId: 's',
      toolCallId: 'tc',
      toolName,
      args: {},
    });
}

describe('wireUnattendedApprovalGate missionAsk', () => {
  it('a trusted turn consults missionAsk; allow lets a flagged call through', async () => {
    const missionAsk = vi.fn<MissionAsk>(async () => ({ verdict: 'allow' }));
    const fire = setup(false, missionAsk);
    expect(await fire('call')).toEqual({});
    expect(missionAsk).toHaveBeenCalledTimes(1);
  });

  it('a trusted turn: refuse is surfaced as the unattended rejection', async () => {
    const missionAsk = vi.fn<MissionAsk>(async () => ({ verdict: 'refuse', why: 'nope' }));
    const result = await setup(false, missionAsk)('call');
    expect(result?.error).toBe('out of mission grant: nope');
  });

  it('unattendedApprovalRejection returns an out-of-grant reason bare, wraps any other', () => {
    expect(unattendedApprovalRejection('call', 'out of mission grant: over_cap')).toBe(
      'out of mission grant: over_cap',
    );
    expect(unattendedApprovalRejection('call', 'call requires explicit approval')).toBe(
      'no human is present to approve call (call requires explicit approval)',
    );
  });

  it('a trusted turn: asked is surfaced bare, saying the owner has been asked', async () => {
    const why = `${MISSION_ASKED_PREFIX}this call is waiting for their answer`;
    const missionAsk = vi.fn<MissionAsk>(async () => ({ verdict: 'asked', why }));
    const result = await setup(false, missionAsk)('call');
    expect(result?.error).toBe(why);
    expect(unattendedApprovalRejection('call', why)).toBe(why);
  });

  it('a remote-sender turn never consults missionAsk and is refused', async () => {
    const missionAsk = vi.fn<MissionAsk>(async () => ({ verdict: 'allow' }));
    const result = await setup(true, missionAsk)('call');
    expect(missionAsk).not.toHaveBeenCalled();
    expect(result?.error).toContain('cannot show an approval prompt');
  });
});
