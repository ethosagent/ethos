import { DefaultHookRegistry, DefaultPersonalityRegistry } from '@ethosagent/core';
import type { BeforeToolCallPayload } from '@ethosagent/types';
import { describe, expect, it } from 'vitest';
import { createApprovalDangerPredicate, registerRiskClassifiers } from '../approval-seams';
import { PASSTHROUGH_METER } from './helpers/usage-test-kit';

function payload(toolName: string, args: unknown): BeforeToolCallPayload {
  return { sessionId: 'sess-1', toolCallId: 'tc-1', toolName, args };
}

function registryWith(): DefaultPersonalityRegistry {
  return new DefaultPersonalityRegistry();
}

describe('createApprovalDangerPredicate — registered riskClassifiers (plan 08 Task 3.4)', () => {
  function over(hooks: DefaultHookRegistry) {
    return createApprovalDangerPredicate({
      usageMeter: PASSTHROUGH_METER,
      executionPostureFor: () => undefined,
      hooks: [hooks],
      personalities: registryWith(),
      getProvider: async () => {
        throw new Error('provider must not be constructed');
      },
      model: 'm',
    });
  }

  it('picks up classifiers registered on the hook registry it is built over', async () => {
    const hooks = new DefaultHookRegistry();
    registerRiskClassifiers(hooks, [async () => 'target reads Send']);
    expect(await over(hooks)(payload('desktop_click', { effect: 'edit' }))).toBe(
      'target reads Send',
    );
  });

  it('a registry nobody registered on flags no desktop tool', async () => {
    expect(
      await over(new DefaultHookRegistry())(payload('desktop_click', { effect: 'send' })),
    ).toBeNull();
  });
});
