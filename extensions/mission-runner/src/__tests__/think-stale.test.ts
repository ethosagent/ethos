// Review 3, H1: a Think turn may run with the caller's write lock given back (`outsideTickLock`), so
// the owner can pause the mission or change the spec while the model answers. What the model says
// after that is dropped, not written. Enforcers: `MissionPlanner.ensure` (outcome `discarded`) and
// `ensurePremortem` (`stillCurrent`, wired by `MissionVersions`).

import { describe, expect, it } from 'vitest';
import { MissionPlanner } from '../think/version-plan';
import { world } from './question-fixtures';
import { fakeLlm, MAPPED, V0, versionWorld } from './version-fixtures';

const PLAN = {
  items: [{ title: 'first', bodyMd: 'Do it', check: 'it works', kind: 'code', covers: [] }],
};

/** A model whose answer waits for `release()`: the "turn in flight". */
function gated(answer: unknown) {
  let release: () => void = () => {};
  const open = new Promise<void>((r) => {
    release = r;
  });
  let started: () => void = () => {};
  const inFlight = new Promise<void>((r) => {
    started = r;
  });
  const draft = async (): Promise<unknown> => {
    started();
    await open;
    return answer;
  };
  return { draft, release, inFlight };
}

function plannerWorld(g: ReturnType<typeof gated>) {
  const w = world('yolo', { versions: [V0] });
  const planner = new MissionPlanner({
    llm: { draft: g.draft },
    store: w.h.view,
    audit: w.h.audit,
    atomic: (fn) => w.h.store.atomic(fn),
  });
  return { w, planner };
}

describe('a plan that arrives after the mission left active', () => {
  it('is discarded: no item and no event', async () => {
    const g = gated(PLAN);
    const { w, planner } = plannerWorld(g);
    expect(await w.versions.advance(w.h.mission(), w.c)).toEqual({ locked: 'v0' });
    const ensuring = planner.ensure(w.h.mission());
    await g.inFlight;
    // The owner pauses while the turn is in flight.
    w.h.store.updateMission('m1', { state: 'paused' });
    g.release();
    expect(await ensuring).toBe('discarded');
    expect(w.h.store.listBacklog('m1').filter((i) => i.sourceKind === 'plan')).toEqual([]);
    expect(w.h.store.listEvents('m1').filter((e) => e.kind === 'backlog_item')).toEqual([]);
  });

  it('a plan draft that throws after the lock was lost writes no plan_attempt row (review 4, M-A)', async () => {
    const lock = { lost: false };
    const w = world('yolo', { versions: [V0] });
    const planner = new MissionPlanner({
      llm: {
        draft: async () => {
          lock.lost = true;
          throw new Error('model down');
        },
      },
      store: w.h.view,
      audit: w.h.audit,
      atomic: (fn) => w.h.store.atomic(fn),
      tickLock: { lost: () => lock.lost },
    });
    await w.versions.advance(w.h.mission(), w.c);
    const before = w.h.store.listEvents('m1').length;
    expect(await planner.ensure(w.h.mission())).toBe('discarded');
    expect(w.h.store.listEvents('m1')).toHaveLength(before);
  });

  it('a plan for an unchanged, active mission is still written', async () => {
    const g = gated(PLAN);
    const { w, planner } = plannerWorld(g);
    await w.versions.advance(w.h.mission(), w.c);
    const ensuring = planner.ensure(w.h.mission());
    await g.inFlight;
    g.release();
    expect(await ensuring).toBe('planned');
  });
});

describe('a premortem that arrives after the mission left active', () => {
  it('is discarded: no premortem event, and the version does not lock', async () => {
    const g = gated(MAPPED);
    const w = versionWorld('yolo', { versionsDeps: { premortem: { draft: g.draft } } });
    const locking = w.versions.lock(w.h.mission(), 'v1');
    await g.inFlight;
    w.h.store.updateMission('m1', { state: 'paused' });
    g.release();
    expect(await locking).toEqual({ ok: false, code: 'premortem_missing' });
    expect(w.h.store.listEvents('m1').filter((e) => e.kind === 'premortem')).toEqual([]);
    expect(w.h.store.getVersion('m1', 'v1')?.state).toBe('draft');
  });

  it('a draft that throws after the lock was lost writes no attempt_failed row (review 4, M-A)', async () => {
    const g = gated(MAPPED);
    const lock = { lost: false };
    const w = versionWorld('yolo', {
      versionsDeps: {
        premortem: {
          draft: async () => {
            await g.draft();
            throw new Error('model down');
          },
        },
        tickLock: { lost: () => lock.lost },
      },
    });
    const locking = w.versions.lock(w.h.mission(), 'v1');
    await g.inFlight;
    lock.lost = true;
    g.release();
    await locking;
    expect(w.h.store.listEvents('m1').filter((e) => e.kind === 'premortem')).toEqual([]);
    // The stall note is a store write too.
    expect(w.h.store.listEvents('m1').filter((e) => e.kind === 'fyi')).toEqual([]);
  });

  it('a premortem another process wrote meanwhile is kept, ours is dropped (review 4, M-C)', async () => {
    const g = gated(MAPPED);
    const w = versionWorld('yolo', { versionsDeps: { premortem: { draft: g.draft } } });
    const locking = w.versions.lock(w.h.mission(), 'v1');
    await g.inFlight;
    w.h.audit.append({
      missionId: 'm1',
      kind: 'premortem',
      actor: 'mission:auto',
      refStore: 'missions',
      refId: 'v1',
      payload: { version_id: 'v1', ...MAPPED },
    });
    g.release();
    await locking;
    expect(w.h.store.listEvents('m1').filter((e) => e.kind === 'premortem')).toHaveLength(1);
  });

  it('an unchanged mission writes it as before', async () => {
    const llm = fakeLlm();
    const w = versionWorld('yolo', { versionsDeps: { premortem: llm.port } });
    expect(await w.versions.lock(w.h.mission(), 'v1')).toMatchObject({ ok: true });
  });
});
