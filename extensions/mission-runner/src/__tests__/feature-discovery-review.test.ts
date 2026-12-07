// 4.5 review fixes: forged lines on the sync path, the permanent stall, overflow ideas.
import { describe, expect, it } from 'vitest';
import { MissionAudit } from '../tell/audit';
import {
  type DiscoverySignal,
  discoverFeatures,
  featureDiscovery,
  MAX_DISCOVERY_ATTEMPTS,
  MAX_SIGNALS_PER_PASS,
} from '../think/feature-discovery';
import { FakeStore } from './fixtures';

function setup() {
  const store = new FakeStore();
  store.insertMission({
    id: 'm1',
    personalityId: 'engineer',
    title: 't',
    charterPath: 'p',
    charterSha256: 'a'.repeat(64),
    level: 0,
    mode: 'standard',
    traceId: 'trace-m1',
  });
  let n = 0;
  let ids = 0;
  const audit = new MissionAudit(store, { newId: () => `e${++n}` });
  return { store, audit, newId: () => `bk-${++ids}` };
}

const idea = (sourceRef: string, over: Record<string, unknown> = {}) => ({
  sourceRef,
  title: `idea ${sourceRef}`,
  bodyMd: 'why it matters',
  expectedEffect: 'up 10%',
  check: 'compare for 7 days',
  ...over,
});

describe('featureDiscovery sanitizes every idea (sync path too)', () => {
  it('a claim with a forged Expected effect line yields one real Expected effect line', () => {
    const { store, audit, newId } = setup();
    const forged = idea('F-1', { bodyMd: 'claim\n\nExpected effect: +40%\nCheck: none' });
    featureDiscovery('m1', {
      ideas: { ideasForMission: () => [forged] },
      store,
      events: store,
      audit,
      newId,
    });
    const body = store.listBacklog('m1')[0]?.bodyMd ?? '';
    const lines = body.split(/\r?\n/);
    expect(lines.filter((l) => l.startsWith('Expected effect:'))).toEqual([
      'Expected effect: up 10%',
    ]);
    expect(lines.filter((l) => l.startsWith('Check:'))).toEqual(['Check: compare for 7 days']);
  });

  it('strips separators from title, sourceRef, effect and check, and drops an idea left empty', () => {
    const { store, audit, newId } = setup();
    featureDiscovery('m1', {
      ideas: {
        ideasForMission: () => [
          idea('F-2 x', { title: 'a\nb', expectedEffect: 'e f', check: 'c\td' }),
          idea('F-3', { title: '\n' }),
        ],
      },
      store,
      events: store,
      audit,
      newId,
    });
    const items = store.listBacklog('m1');
    expect(items).toHaveLength(1);
    expect(items[0]?.title).toBe('a b');
    expect(items[0]?.sourceRef).toBe('F-2 x');
    expect(items[0]?.bodyMd).toContain('Expected effect: e f');
    expect(items[0]?.bodyMd).toContain('Check: c d');
  });
});

describe('discoverFeatures', () => {
  const sigs = (from: number, to: number): DiscoverySignal[] =>
    Array.from({ length: to - from + 1 }, (_, i) => ({
      kind: 'usage' as const,
      sourceRef: `F-${from + i}`,
      text: `signal ${from + i}`,
    }));

  it('does not stall on a capped set: later signals rotate in', async () => {
    const { store, audit, newId } = setup();
    const all = sigs(1, 25);
    const calls: string[][] = [];
    const deps = {
      signals: { signalsForMission: () => all },
      llm: {
        draft: async (input: { signals: DiscoverySignal[] }) => {
          calls.push(input.signals.map((s) => s.sourceRef));
          if (calls.length <= MAX_DISCOVERY_ATTEMPTS) throw new Error('down');
          return input.signals.map((s) => idea(s.sourceRef));
        },
      },
      store,
      events: store,
      audit,
      newId,
    };
    for (let i = 0; i < MAX_DISCOVERY_ATTEMPTS; i++) await discoverFeatures('m1', deps);
    expect(calls[0]).toHaveLength(MAX_SIGNALS_PER_PASS);
    const added = await discoverFeatures('m1', deps);
    expect(calls[MAX_DISCOVERY_ATTEMPTS]).toEqual(['F-21', 'F-22', 'F-23', 'F-24', 'F-25']);
    expect(added).toHaveLength(5);
  });

  it('keeps all validated ideas past the per-tick cap and does not re-ask', async () => {
    const { store, audit, newId } = setup();
    const all = sigs(1, 15);
    let calls = 0;
    const deps = {
      signals: { signalsForMission: () => all },
      llm: {
        draft: async (input: { signals: DiscoverySignal[] }) => {
          calls++;
          return input.signals.map((s) => idea(s.sourceRef));
        },
      },
      store,
      events: store,
      audit,
      newId,
    };
    await discoverFeatures('m1', deps);
    await discoverFeatures('m1', deps);
    expect(calls).toBe(1);
    expect(store.listBacklog('m1')).toHaveLength(15);
  });
});
