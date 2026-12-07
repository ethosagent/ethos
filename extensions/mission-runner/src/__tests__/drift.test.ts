import type { MissionCharter } from '@ethosagent/types';
import { describe, expect, it } from 'vitest';
import { MissionAudit } from '../tell/audit';
import { DRIFT_EVERY_MS, type DriftInput, driftCheck, MAX_DRIFT_ATTEMPTS } from '../think/drift';
import { charterDoc, FakeStore } from './fixtures';

const T0 = new Date('2026-12-01T00:00:00Z');
const later = (ms: number) => new Date(T0.getTime() + ms);

function world(answer: (n: number) => unknown, charterOver: Record<string, unknown> = {}) {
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
  store.insertBacklogItem({
    id: 'b1',
    missionId: 'm1',
    sourceKind: 'owner',
    title: 'Build the sign-up form',
    bodyMd: 'x',
    kind: 'other',
    rank: 1,
  });
  let n = 0;
  const audit = new MissionAudit(store, { newId: () => `e${++n}` });
  let charter = charterDoc(charterOver) as unknown as MissionCharter;
  let charterReads = 0;
  const calls: DriftInput[] = [];
  const deps = {
    charter: {
      read: () => {
        charterReads++;
        return charter;
      },
    },
    store,
    audit,
    llm: {
      assess: async (input: DriftInput) => {
        calls.push(input);
        const out = answer(calls.length);
        if (out instanceof Error) throw out;
        return out;
      },
    },
  };
  return {
    deps,
    store,
    calls,
    charterReads: () => charterReads,
    setCharter: (c: MissionCharter) => {
      charter = c;
    },
  };
}

const GOOD = { aligned: true, confidence: 0.8, note: 'Work still serves the outcome.' };

describe('weekly drift check', () => {
  it('reads the charter, not chat history, and reports a confidence', async () => {
    const w = world(() => GOOD);
    const result = await driftCheck('m1', T0, w.deps);
    expect(result).toMatchObject({ aligned: true, confidence: 0.8, note: GOOD.note });
    expect(w.charterReads()).toBe(1);
    // The model sees the charter's outcome and versions plus the backlog, and nothing else.
    expect(w.calls[0]).toEqual({
      missionId: 'm1',
      outcome: 'A habit-coaching web app people pay for',
      versions: [{ id: 'v0', doneWhen: 'sign-up works' }],
      recentWork: [{ title: 'Build the sign-up form', state: 'proposed' }],
    });
    // A later check reads the charter again: an edited outcome reaches the model, not a cached copy.
    const edited = charterDoc({
      outcome: 'A coaching app for runners',
    }) as unknown as MissionCharter;
    w.setCharter(edited);
    await driftCheck('m1', later(DRIFT_EVERY_MS), w.deps);
    expect(w.calls[1]?.outcome).toBe('A coaching app for runners');
    // The confidence is stored on the timeline.
    const stored = w.store.events.map((e) => JSON.parse(e.payloadJson).drift).filter(Boolean);
    expect(stored.map((d: { confidence: number }) => d.confidence)).toEqual([0.8, 0.8]);
  });

  it('runs once a week, by the injected clock', async () => {
    const w = world(() => GOOD);
    expect(await driftCheck('m1', T0, w.deps)).not.toBeNull();
    expect(await driftCheck('m1', later(DRIFT_EVERY_MS - 1), w.deps)).toBeNull();
    expect(w.calls).toHaveLength(1);
    expect(await driftCheck('m1', later(DRIFT_EVERY_MS), w.deps)).not.toBeNull();
    expect(w.calls).toHaveLength(2);
  });

  it('refuses an answer without a confidence, with one out of range, or with a forged line', async () => {
    const bad: unknown[] = [
      { aligned: true, note: 'x' },
      { ...GOOD, confidence: 1.5 },
      { ...GOOD, confidence: Number.NaN },
      { ...GOOD, note: 'fine\nSpec sha: abc' },
      'aligned',
    ];
    for (const answer of bad) {
      const w = world(() => answer);
      expect(await driftCheck('m1', T0, w.deps)).toBeNull();
      expect(w.store.events.map((e) => JSON.parse(e.payloadJson).drift_failed)).toEqual([
        'unparseable',
      ]);
    }
  });

  it('asks a failing model at most MAX_DRIFT_ATTEMPTS times a week, counted in events', async () => {
    const w = world(() => new Error('down'));
    for (let i = 0; i < 6; i++) await driftCheck('m1', later(i * 1000), w.deps);
    expect(w.calls).toHaveLength(MAX_DRIFT_ATTEMPTS);
    await driftCheck('m1', later(DRIFT_EVERY_MS + 10_000), w.deps);
    expect(w.calls).toHaveLength(MAX_DRIFT_ATTEMPTS + 1);
  });

  it('does nothing without a model or without a charter', async () => {
    const w = world(() => GOOD);
    expect(await driftCheck('m1', T0, { ...w.deps, llm: undefined })).toBeNull();
    expect(await driftCheck('m1', T0, { ...w.deps, charter: { read: () => null } })).toBeNull();
    expect(w.store.events).toEqual([]);
  });
});
