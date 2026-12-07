import type { BacklogItem } from '@ethosagent/types';
import { describe, expect, it } from 'vitest';
import { MissionAudit } from '../tell/audit';
import { featureDiscovery, MAX_NEW_ITEMS_PER_TICK } from '../think/feature-discovery';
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
          { sourceRef: 'F-1', title: 'a', bodyMd: 'x' },
          { sourceRef: 'F-2', title: 'b', bodyMd: 'y' },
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
