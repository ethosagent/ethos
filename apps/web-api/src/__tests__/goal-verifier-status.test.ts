import { describe, expect, it } from 'vitest';
import { InMemoryGoalStore, recordingExecutor } from '../services/__tests__/in-memory-goals';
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
        // Wiring's warnings, as raised: a deep-role alias is unknown although the `same` slot's family is known.
        panelWarnings: [
          { code: 'worker_unknown', message: 'the worker model family of deep-x is unknown' },
          { code: 'single_provider_review', message: 'no cross-family judge' },
        ],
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
    expect(out.judge.warnings).toEqual([
      { code: 'worker_unknown', message: 'the worker model family of deep-x is unknown' },
      { code: 'single_provider_review', message: 'no cross-family judge' },
    ]);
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
        panelWarnings: [],
      },
      async () => true,
    ).verifierStatus();
    expect(out).toEqual({
      composed: true,
      mode: 'off',
      finishOnly: true,
      docker: true,
      diskCapNote: null,
      judge: { sameFamily: 'allow', slots: [], warnings: [] },
    });
  });

  it('docker is null when the backend cannot probe it, and false when it says so', async () => {
    const composed = {
      configuredDrivers: () => new Set<string>(),
      mode: 'required',
      finishOnly: false,
      diskCapNote: async () => null,
      judgeSlots: [slot('same', 'anthropic'), slot('cross', 'openai')],
      settings: { judge: { sameFamily: 'review' } },
      panelWarnings: [],
    };
    expect((await svc(composed).verifierStatus()).docker).toBeNull();
    const out = await svc(composed, async () => false).verifierStatus();
    expect(out.docker).toBe(false);
    expect(out.finishOnly).toBe(false);
    expect(out.judge.slots).toEqual([slot('same', 'anthropic'), slot('cross', 'openai')]);
  });
});
