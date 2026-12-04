import { describe, expect, it } from 'vitest';
import { InMemoryGoalStore, recordingExecutor } from '../services/__tests__/in-memory-goals';
import { judgePanelWarnings } from '../services/goal-verifier-status';
import { GoalsService } from '../services/goals.service';

// `goals.verifierStatus`: what is in force right now (docker, disk cap, judge panel), read-only.

const slot = (
  role: 'cross' | 'same',
  family: string,
  alias = role === 'same' ? 'worker' : 'judge',
) => ({
  alias,
  family,
  role,
});

describe('judgePanelWarnings', () => {
  it('a cross-family judge and a known worker family: no warning', () => {
    expect(
      judgePanelWarnings([slot('same', 'anthropic'), slot('cross', 'openai')], 'review'),
    ).toEqual([]);
  });

  it('no cross judge under sameFamily review: single-provider review, rubric goes to a person', () => {
    const w = judgePanelWarnings([slot('same', 'anthropic')], 'review');
    expect(w.map((x) => x.code)).toEqual(['single_provider_review']);
    expect(w[0]?.message).toContain('person');
  });

  it('no cross judge under sameFamily allow: the level drops to verified_host', () => {
    const w = judgePanelWarnings([slot('same', 'anthropic')], 'allow');
    expect(w.map((x) => x.code)).toEqual(['single_provider_allow']);
    expect(w[0]?.message).toContain('verified_host');
  });

  it('an unknown worker family is named, with the key to set', () => {
    const w = judgePanelWarnings([slot('same', 'unknown')], 'review');
    expect(w.map((x) => x.code)).toContain('worker_unknown');
    expect(w.find((x) => x.code === 'worker_unknown')?.message).toContain(
      'goals.verifier.families',
    );
  });
});

describe('GoalsService.verifierStatus', () => {
  const svc = (composed?: object, dockerAvailable?: () => Promise<boolean>) =>
    new GoalsService({
      goals: {
        store: new InMemoryGoalStore(),
        executor: recordingExecutor({ canExecute: true }),
        ...(composed ? { composed: composed as never } : {}),
        ...(dockerAvailable ? { dockerAvailable } : {}),
      },
    });

  it('nothing composed (mode off, nothing waiting): composed false, nothing probed', async () => {
    expect(await svc().verifierStatus()).toEqual({
      composed: false,
      mode: null,
      finishOnly: false,
      docker: null,
      diskCapNote: null,
      judge: { sameFamily: null, slots: [], warnings: [] },
    });
  });

  it('composed: docker, the disk-cap note and the panel with its warnings', async () => {
    const out = await svc(
      {
        configuredDrivers: () => new Set(),
        mode: 'optional',
        finishOnly: false,
        diskCapNote: async () => 'No disk cap: this docker daemon cannot enforce it.',
        judgeSlots: [slot('same', 'anthropic')],
        settings: { judge: { sameFamily: 'review' } },
      },
      async () => false,
    ).verifierStatus();
    expect(out).toMatchObject({
      composed: true,
      mode: 'optional',
      docker: false,
      diskCapNote: 'No disk cap: this docker daemon cannot enforce it.',
      judge: { sameFamily: 'review', slots: [slot('same', 'anthropic')] },
    });
    expect(out.judge.warnings.map((w) => w.code)).toEqual(['single_provider_review']);
  });

  it('the kill switch (mode off, finish-only) is reported as such', async () => {
    const out = await svc(
      {
        configuredDrivers: () => new Set(),
        mode: 'off',
        finishOnly: true,
        diskCapNote: async () => null,
        judgeSlots: [],
        settings: { judge: { sameFamily: 'allow' } },
      },
      async () => true,
    ).verifierStatus();
    expect(out).toMatchObject({ composed: true, mode: 'off', finishOnly: true, docker: true });
  });
});
