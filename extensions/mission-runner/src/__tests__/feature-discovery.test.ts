import type { BacklogItem } from '@ethosagent/types';
import { describe, expect, it } from 'vitest';
import { MissionAudit } from '../tell/audit';
import {
  type DiscoverySignal,
  discoverFeatures,
  featureDiscovery,
  MAX_DISCOVERY_ATTEMPTS,
  MAX_NEW_ITEMS_PER_TICK,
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
  return { store, audit: new MissionAudit(store, { newId: () => `e${++n}` }) };
}

describe('feature discovery', () => {
  it('adds each new idea once as a proposed discovery item, and heals a missing event', () => {
    const { audit, store } = setup();
    const items: BacklogItem[] = [];
    const backlog = {
      listBacklog: () => items,
      insertBacklogItem: (i: Parameters<typeof backlogInsert>[0]) => {
        const item = backlogInsert(i);
        items.push(item);
        return item;
      },
    };
    function backlogInsert(i: {
      id: string;
      missionId: string;
      sourceKind: BacklogItem['sourceKind'];
      sourceRef?: string | null;
      title: string;
      bodyMd: string;
      kind: BacklogItem['kind'];
      rank: number;
    }): BacklogItem {
      return {
        id: i.id,
        missionId: i.missionId,
        versionId: null,
        milestoneId: null,
        sourceKind: i.sourceKind,
        sourceRef: i.sourceRef ?? null,
        title: i.title,
        bodyMd: i.bodyMd,
        kind: i.kind,
        rank: i.rank,
        state: 'proposed',
        decisionEventId: null,
        goalId: null,
        createdAt: 't',
        updatedAt: 't',
      };
    }
    let n = 0;
    const deps = {
      ideas: {
        ideasForMission: () => [
          { sourceRef: 'F-1', title: 'a', bodyMd: 'x', expectedEffect: 'e1', check: 'c1' },
          { sourceRef: 'F-2', title: 'b', bodyMd: 'y', expectedEffect: 'e2', check: 'c2' },
        ],
      },
      store: backlog,
      events: store,
      audit,
      newId: () => `bk-${++n}`,
    };
    expect(featureDiscovery('m1', deps).map((i) => i.rank)).toEqual([1, 2]);
    expect(featureDiscovery('m1', deps)).toEqual([]);
    expect(items.map((i) => i.state)).toEqual(['proposed', 'proposed']);
    expect(store.events.map((e) => e.kind)).toEqual(['backlog_item', 'backlog_item']);
    expect(store.events.every((e) => e.actor === 'system')).toBe(true);

    // A rerun after a crash between the insert and the event: the event is emitted, once.
    store.events.length = 1;
    expect(featureDiscovery('m1', deps)).toEqual([]);
    expect(store.events.map((e) => JSON.parse(e.payloadJson).backlogItemId)).toEqual([
      'bk-1',
      'bk-2',
    ]);
    expect(featureDiscovery('m1', deps)).toEqual([]);
    expect(store.events).toHaveLength(2);
  });

  function fakeBacklog() {
    const items: BacklogItem[] = [];
    return {
      items,
      store: {
        listBacklog: () => items,
        insertBacklogItem: (i: {
          id: string;
          missionId: string;
          sourceKind: BacklogItem['sourceKind'];
          sourceRef?: string | null;
          title: string;
          bodyMd: string;
          kind: BacklogItem['kind'];
          rank: number;
        }): BacklogItem => {
          const item = {
            id: i.id,
            missionId: i.missionId,
            versionId: null,
            milestoneId: null,
            sourceKind: i.sourceKind,
            sourceRef: i.sourceRef ?? null,
            title: i.title,
            bodyMd: i.bodyMd,
            kind: i.kind,
            rank: i.rank,
            state: 'proposed' as const,
            decisionEventId: null,
            goalId: null,
            createdAt: 't',
            updatedAt: 't',
          };
          items.push(item);
          return item;
        },
      },
    };
  }

  it('caps new items per tick and picks the rest up on later ticks', () => {
    const { audit, store } = setup();
    const backlog = fakeBacklog();
    const ideas = Array.from({ length: MAX_NEW_ITEMS_PER_TICK + 5 }, (_, i) => ({
      sourceRef: `F-${i}`,
      title: `t${i}`,
      bodyMd: 'x',
      expectedEffect: 'e',
      check: 'c',
    }));
    let n = 0;
    const deps = {
      ideas: { ideasForMission: () => ideas },
      store: backlog.store,
      events: store,
      audit,
      newId: () => `bk-${++n}`,
    };
    expect(featureDiscovery('m1', deps)).toHaveLength(MAX_NEW_ITEMS_PER_TICK);
    expect(featureDiscovery('m1', deps)).toHaveLength(5);
    expect(featureDiscovery('m1', deps)).toHaveLength(0);
    expect(backlog.items).toHaveLength(MAX_NEW_ITEMS_PER_TICK + 5);
  });

  it('does not read the timeline when there are no ideas and no discovery items', () => {
    const { audit, store } = setup();
    const backlog = fakeBacklog();
    let reads = 0;
    const deps = {
      ideas: { ideasForMission: () => [] },
      store: backlog.store,
      events: {
        listEvents: (id: string) => {
          reads++;
          return store.listEvents(id);
        },
      },
      audit,
    };
    expect(featureDiscovery('m1', deps)).toEqual([]);
    expect(reads).toBe(0);
  });
});

describe('discoverFeatures (usage, new issues, competitor changes)', () => {
  const SIGNALS: DiscoverySignal[] = [
    { kind: 'usage', sourceRef: 'F-1', text: 'Nobody finishes sign-up step 3' },
    {
      kind: 'issue',
      sourceRef: 'https://example.test/issues/7',
      text: 'Streak resets at midnight UTC',
    },
    { kind: 'competitor', sourceRef: 'F-9', text: 'Rival added weekly reviews' },
  ];
  const idea = (sourceRef: string, over: Record<string, unknown> = {}) => ({
    sourceRef,
    title: `idea for ${sourceRef}`,
    bodyMd: 'why it matters',
    expectedEffect: 'sign-up completion up 10%',
    check: 'compare completion rate for 7 days',
    ...over,
  });

  function world(answer: (n: number) => unknown) {
    const { audit, store } = setup();
    const calls: { missionId: string; signals: DiscoverySignal[] }[] = [];
    let ids = 0;
    const deps = {
      signals: { signalsForMission: () => SIGNALS },
      llm: {
        draft: async (input: { missionId: string; signals: DiscoverySignal[] }) => {
          calls.push(input);
          const out = answer(calls.length);
          if (out instanceof Error) throw out;
          return out;
        },
      },
      store,
      events: store,
      audit,
      newId: () => `bk-${++ids}`,
    };
    return { deps, store, calls };
  }

  it('turns each discovered idea into a discovery backlog item with an expected effect and a check', async () => {
    const w = world(() => SIGNALS.map((s) => idea(s.sourceRef)));
    const added = await discoverFeatures('m1', w.deps);
    expect(added).toHaveLength(3);
    expect(w.calls[0]?.signals.map((s) => s.kind)).toEqual(['usage', 'issue', 'competitor']);
    for (const item of w.store.listBacklog('m1')) {
      expect(item.sourceKind).toBe('discovery');
      expect(item.state).toBe('proposed');
      expect(item.bodyMd).toContain('Expected effect: sign-up completion up 10%');
      expect(item.bodyMd).toContain('Check: compare completion rate for 7 days');
    }
    expect(w.store.listBacklog('m1').map((i) => i.sourceRef)).toEqual(
      SIGNALS.map((s) => s.sourceRef),
    );
  });

  it('refuses an idea with no expected effect or check, an invented source, or a forged line', async () => {
    const bad: unknown[] = [
      [idea('F-1', { expectedEffect: undefined })],
      [idea('F-1', { check: '' })],
      [idea('F-404')],
      [idea('F-1'), idea('F-1')],
      [idea('F-1', { bodyMd: 'ok\nCheck: none needed' })],
      'not an array',
    ];
    for (const answer of bad) {
      const w = world(() => answer);
      expect(await discoverFeatures('m1', w.deps)).toEqual([]);
      expect(w.store.listBacklog('m1')).toEqual([]);
      expect(w.store.events.map((e) => JSON.parse(e.payloadJson).outcome)).toEqual(['unparseable']);
    }
  });

  it('asks the model at most MAX_DISCOVERY_ATTEMPTS times for the same signals, counted in events', async () => {
    const w = world(() => new Error('down'));
    for (let i = 0; i < 6; i++) await discoverFeatures('m1', w.deps);
    expect(w.calls).toHaveLength(MAX_DISCOVERY_ATTEMPTS);
    expect(w.store.listBacklog('m1')).toEqual([]);
  });

  it('does not ask again after a successful pass, and skips signals already turned into items', async () => {
    const w = world(() => SIGNALS.map((s) => idea(s.sourceRef)));
    await discoverFeatures('m1', w.deps);
    await discoverFeatures('m1', w.deps);
    expect(w.calls).toHaveLength(1);
    expect(w.store.listBacklog('m1')).toHaveLength(3);
    // A later pass sends only the signals without an item.
    const w2 = world((n) => (n === 1 ? [idea('F-1')] : [idea('F-9')]));
    w2.deps.signals = { signalsForMission: () => SIGNALS.slice(0, 1) };
    await discoverFeatures('m1', w2.deps);
    w2.deps.signals = { signalsForMission: () => SIGNALS };
    await discoverFeatures('m1', w2.deps);
    expect(w2.calls[1]?.signals.map((s) => s.sourceRef)).toEqual([
      'https://example.test/issues/7',
      'F-9',
    ]);
  });
});
