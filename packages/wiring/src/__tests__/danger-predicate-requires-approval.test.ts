import type { BeforeToolCallPayload, PersonalityConfig } from '@ethosagent/types';
import { describe, expect, it } from 'vitest';
import { createDangerPredicate } from '../danger-predicate';

// basis-existing-issues D2 (I-12): `Tool.requiresApproval: true` is a real gate,
// enforced by `createDangerPredicate`'s `requiresApproval` option.

function payload(toolName: string): BeforeToolCallPayload {
  return { sessionId: 's', toolCallId: 'tc', toolName, args: {} };
}

function person(approvalMode: 'manual' | 'smart' | 'off'): PersonalityConfig {
  return { id: 'p', name: 'P', safety: { approvalMode } };
}

const flagsPlugin = (name: string): boolean => name === 'plugin_tool';

describe('createDangerPredicate — requiresApproval option', () => {
  it.each(['manual', 'smart', 'off'] as const)(
    'a tool with requiresApproval is flagged in every mode (%s)',
    async (mode) => {
      const pred = createDangerPredicate({
        requiresApproval: flagsPlugin,
        getPersonality: () => person(mode),
        // smart without a reviewer degrades to manual and surfaces the reason.
      });
      expect(await pred(payload('plugin_tool'))).toBe('plugin_tool requires explicit approval');
      expect(await pred(payload('other_tool'))).toBeNull();
    },
  );

  it('off + allowAutoApproveDangerousTools pre-authorizes it like any flagged tool', async () => {
    const pred = createDangerPredicate({
      requiresApproval: flagsPlugin,
      getPersonality: () => person('off'),
      allowAutoApproveDangerousTools: true,
    });
    expect(await pred(payload('plugin_tool'))).toBeNull();
  });

  it('no lookup passed → behaviour unchanged', async () => {
    const pred = createDangerPredicate({ getPersonality: () => person('manual') });
    expect(await pred(payload('plugin_tool'))).toBeNull();
  });
});
