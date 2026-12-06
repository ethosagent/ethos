import type { BacklogItem } from '@ethosagent/types';
import { describe, expect, it } from 'vitest';
import { MissionAudit } from '../tell/audit';
import { briefIntake, briefOptions, type IntakeBrief } from '../think/brief-intake';
import { featureDiscovery } from '../think/feature-discovery';
import { FakeStore } from './fixtures';

function setup(briefs: IntakeBrief[]) {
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
  const audit = new MissionAudit(store, { newId: () => `e${++n}` });
  const calls: string[] = [];
  const port = {
    listBriefsForMission: (id: string) => {
      calls.push(id);
      return briefs;
    },
  };
  return { store, audit, deps: { briefs: port, audit, events: store }, calls };
}

const brief = (id: string, body: string, rec: string | null = null): IntakeBrief => ({
  id,
  explorationId: 'EXP-0001',
  version: 1,
  bodyMd: body,
  recommendedOption: rec,
  partial: false,
});
const BODY = '## Found\n- x\n\n## Options\n- Ship the wizard\n* Cut the form\n\n## Risk\nlow\n';

describe('brief intake', () => {
  it('parses only the Options section', () => {
    expect(briefOptions(BODY)).toEqual(['Ship the wizard', 'Cut the form']);
    expect(briefOptions('## Found\n- x')).toEqual([]);
  });

  it('creates one suggestion event per brief option, no duplicates on re-run', () => {
    const { deps, store, calls } = setup([brief('B-1', BODY, 'Cut the form'), brief('B-2', BODY)]);
    const first = briefIntake('m1', deps);
    expect(first.created).toHaveLength(4);
    expect(first.duplicates).toBe(0);
    expect(store.events.map((e) => e.kind)).toEqual(Array(4).fill('suggestion'));
    expect(store.events.every((e) => e.refStore === 'initiatives')).toBe(true);
    expect(store.events.map((e) => e.refId)).toEqual(['B-1', 'B-1', 'B-2', 'B-2']);
    const first1 = JSON.parse(store.events[1]?.payloadJson ?? '{}');
    expect(first1).toMatchObject({ key: 'B-1#1', option: 'Cut the form', recommended: true });

    const again = briefIntake('m1', deps);
    expect(again.created).toEqual([]);
    expect(again.duplicates).toBe(4);
    expect(store.events).toHaveLength(4);
    // Only the read port was called; nothing else on Think is reachable from here.
    expect(calls).toEqual(['m1', 'm1']);
  });

  it('records a new brief version without repeating the old one', () => {
    const briefs = [brief('B-1', BODY)];
    const { deps, store } = setup(briefs);
    briefIntake('m1', deps);
    briefs.push({ ...brief('B-2', '## Options\n- Dig deeper'), version: 2 });
    expect(briefIntake('m1', deps).created).toHaveLength(1);
    expect(store.events).toHaveLength(3);
  });
});

describe('feature discovery', () => {
  it('adds each new idea once as a proposed discovery item', () => {
    const { audit, store } = setup([]);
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
      audit,
      newId: () => `bk-${++n}`,
    };
    expect(featureDiscovery('m1', deps).map((i) => i.rank)).toEqual([1, 2]);
    expect(featureDiscovery('m1', deps)).toEqual([]);
    expect(items.map((i) => i.state)).toEqual(['proposed', 'proposed']);
    expect(store.events.map((e) => e.kind)).toEqual(['backlog_item', 'backlog_item']);
  });
});
