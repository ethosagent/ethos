import type { Mission, MissionEvent } from '@ethosagent/types';
import { describe, expect, it } from 'vitest';
import { MissionAudit } from '../tell/audit';
import { FakeStore } from './fixtures';

function setup(refs: ConstructorParameters<typeof MissionAudit>[1] = {}) {
  const store = new FakeStore();
  const mission: Mission = store.insertMission({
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
  const audit = new MissionAudit(store, { newId: () => `e${++n}`, ...refs });
  return { store, mission, audit };
}

describe('mission audit lineage', () => {
  it('every event carries the mission trace id', () => {
    const { audit, store } = setup();
    // The caller cannot choose the trace id: append reads it from the mission row.
    audit.append({ missionId: 'm1', kind: 'fyi', actor: 'system', payload: { a: 1 } });
    audit.append({ missionId: 'm1', kind: 'report', actor: 'cli', payload: 'x' });
    expect(store.events.map((e) => e.traceId)).toEqual(['trace-m1', 'trace-m1']);
    expect(() =>
      audit.append({ missionId: 'nope', kind: 'fyi', actor: 'system', payload: {} }),
    ).toThrow(/mission_not_found/);
  });

  it('lineage walks action -> tool_call -> attempt -> goal -> backlog_item -> decision -> suggestion and back', () => {
    const { audit } = setup();
    const chain = [
      'suggestion',
      'decision',
      'backlog_item',
      'goal',
      'attempt',
      'tool_call',
      'action',
    ] as const;
    const ids: string[] = [];
    for (const kind of chain) {
      const parent = ids.at(-1);
      const e = audit.append({
        missionId: 'm1',
        kind,
        actor: 'mission:auto',
        payload: { kind },
        ...(parent ? { parentId: parent } : {}),
      });
      ids.push(e.id);
    }
    // A sibling branch must not appear in the action's chain.
    const sibling = audit.append({
      missionId: 'm1',
      kind: 'fyi',
      actor: 'system',
      payload: {},
      parentId: ids[1] as string,
    });

    const kinds = (es: MissionEvent[]) => es.map((e) => e.kind);
    const fromAction = audit.lineage('m1', ids[6] as string);
    expect(kinds(fromAction?.ancestors ?? [])).toEqual([...chain].slice(0, 6));
    expect(fromAction?.descendants).toEqual([]);

    const fromSuggestion = audit.lineage('m1', ids[0] as string);
    expect(fromSuggestion?.ancestors).toEqual([]);
    expect(kinds(fromSuggestion?.descendants ?? []).sort()).toEqual(
      [...chain.slice(1), 'fyi'].sort(),
    );
    expect(fromSuggestion?.descendants.map((e) => e.id)).toContain(sibling.id);
    expect(audit.lineage('m1', 'missing')).toBeNull();
    expect(audit.lineage('other-mission', ids[0] as string)).toBeNull();
  });

  it('lineage terminates on a parent cycle', () => {
    const { audit, store } = setup();
    const a = audit.append({ missionId: 'm1', kind: 'fyi', actor: 'system', payload: {} });
    const b = audit.append({
      missionId: 'm1',
      kind: 'fyi',
      actor: 'system',
      payload: {},
      parentId: a.id,
    });
    // Corrupt the in-memory fake into a cycle; the real store refuses UPDATE, so this is the worst case.
    const first = store.events.find((e) => e.id === a.id);
    if (first) first.parentId = b.id;
    expect(audit.lineage('m1', b.id)?.ancestors.map((e) => e.id)).toEqual([a.id]);
  });

  it('timeline joins initiatives/goals/observability refs read-only', async () => {
    const calls: string[] = [];
    const readOnly = (store: string, rows: Record<string, unknown>) => (id: string) => {
      calls.push(`${store}:${id}`);
      if (id === 'boom') throw new Error('reader failed');
      return rows[id] ?? null;
    };
    const { audit, store } = setup({
      refs: {
        initiatives: readOnly('initiatives', { 'B-1': { title: 'brief' } }),
        goals: readOnly('goals', { 'G-1': { status: 'done' } }),
        observability: readOnly('observability', { 'span-1': { name: 'tool' } }),
      },
    });
    audit.append({
      missionId: 'm1',
      kind: 'suggestion',
      actor: 'mission:auto',
      payload: {},
      refStore: 'initiatives',
      refId: 'B-1',
    });
    audit.append({
      missionId: 'm1',
      kind: 'goal',
      actor: 'mission:auto',
      payload: {},
      refStore: 'goals',
      refId: 'G-1',
    });
    audit.append({
      missionId: 'm1',
      kind: 'goal',
      actor: 'mission:auto',
      payload: {},
      refStore: 'goals',
      refId: 'G-1',
    });
    audit.append({
      missionId: 'm1',
      kind: 'tool_call',
      actor: 'mission:auto',
      payload: {},
      refStore: 'observability',
      refId: 'span-1',
    });
    audit.append({
      missionId: 'm1',
      kind: 'goal',
      actor: 'mission:auto',
      payload: {},
      refStore: 'goals',
      refId: 'boom',
    });
    audit.append({
      missionId: 'm1',
      kind: 'evidence',
      actor: 'mission:auto',
      payload: {},
      refStore: 'evidence',
      refId: 'ev-1',
    });
    audit.append({ missionId: 'm1', kind: 'fyi', actor: 'system', payload: {} });

    const before = JSON.stringify(store.events);
    const t = await audit.timeline('m1');
    expect(t.map((x) => x.ref)).toEqual([
      { title: 'brief' },
      { status: 'done' },
      { status: 'done' },
      { name: 'tool' },
      null,
      undefined, // no reader for evidence
      undefined, // no ref at all
    ]);
    expect(t[4]?.refError).toBe('reader failed');
    expect(calls).toEqual(['initiatives:B-1', 'goals:G-1', 'observability:span-1', 'goals:boom']);
    // The join is read-time only: the stored events did not change.
    expect(JSON.stringify(store.events)).toBe(before);
  });
});
