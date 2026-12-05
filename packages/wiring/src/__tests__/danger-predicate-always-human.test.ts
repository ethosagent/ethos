// plan actionable-failures D8 / K5 — `apply_remedy` is in ALWAYS_HUMAN_TOOLS: no approval mode and no
// operator opt-in lets anything but a human approve it, so an unattended gate refuses it.
import type { BeforeToolCallPayload, PersonalityConfig } from '@ethosagent/types';
import { describe, expect, it } from 'vitest';
import { ALWAYS_HUMAN_TOOLS, createDangerPredicate } from '../danger-predicate';

const payload = (toolName: string): BeforeToolCallPayload => ({
  sessionId: 's',
  toolCallId: 'tc',
  toolName,
  args: { id: 'DOCKER_IMAGE_NOT_PULLED' },
});
const person = (approvalMode: 'manual' | 'smart' | 'off'): PersonalityConfig => ({
  id: 'p',
  name: 'P',
  safety: { approvalMode },
});

describe('ALWAYS_HUMAN_TOOLS', () => {
  it('lists apply_remedy', () => {
    expect(ALWAYS_HUMAN_TOOLS).toContain('apply_remedy');
  });

  it.each(['manual', 'smart', 'off'] as const)('is flagged in %s mode', async (mode) => {
    const pred = createDangerPredicate({ getPersonality: () => person(mode) });
    expect(await pred(payload('apply_remedy'))).toMatch(/apply_remedy/);
  });

  it('off + allowAutoApproveDangerousTools does NOT pre-authorize it', async () => {
    const pred = createDangerPredicate({
      getPersonality: () => person('off'),
      allowAutoApproveDangerousTools: true,
    });
    expect(await pred(payload('apply_remedy'))).toMatch(/apply_remedy/);
  });

  it('a smart reviewer approve does NOT auto-approve it', async () => {
    const pred = createDangerPredicate({
      getPersonality: () => person('smart'),
      smartApprove: async () => ({ decision: 'approve', reason: 'fine' }),
    });
    expect(await pred(payload('apply_remedy'))).toMatch(/apply_remedy/);
  });
});
