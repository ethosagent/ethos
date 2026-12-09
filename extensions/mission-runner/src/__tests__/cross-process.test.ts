import type { SQLiteMissionStore } from '@ethosagent/mission-store';
import { describe, expect, it } from 'vitest';
import { createMissionStateMachine, type MissionStateMachineDeps } from '../state-machine';
import { createMissionAuditView } from '../store-view';
import { MissionAudit } from '../tell/audit';
import { thrown, twoHandles } from './real-fixtures';

const LOCKED = /locked|busy/i;
const ownerPause = {
  state: 'paused',
  pausedReason: { code: 'owner_paused', message: 'owner says stop' },
} as const;

/** `thrown`, but remembers the message so the hook can report it after the interleave. */
function attemptB(into: { err: string | null; committed: boolean }, fn: () => unknown) {
  return () => {
    into.err = thrown(fn);
    into.committed = into.err === null;
  };
}

describe('SF-1: the machine decides on the row it writes (two handles, one db file)', () => {
  it('an owner pause is never overwritten by a concurrent tick pause', () => {
    const p = twoHandles();
    const b = { err: null as string | null, committed: false };
    p.between(attemptB(b, () => p.B.machine.transition('m1', ownerPause, 'cli')));
    p.A.machine.transition(
      'm1',
      {
        state: 'paused',
        pausedReason: { code: 'missions_disabled', message: 'missions are disabled' },
      },
      'system',
    );
    // The other process could not commit between A's read and A's write ...
    expect(b.err).toMatch(LOCKED);
    // ... and whatever committed last, a committed owner pause is the row.
    if (b.committed) expect(p.row().pausedReasonCode).toBe('owner_paused');
    // The owner's pause, made after A's commit, sticks: a system resume is refused.
    p.B.machine.transition(
      'm1',
      { pausedReason: { code: 'owner_paused', message: 'mine' } },
      'cli',
    );
    expect(thrown(() => p.A.machine.transition('m1', { state: 'active' }, 'system'))).toMatch(
      /owner_required/,
    );
    expect(p.row()).toMatchObject({ state: 'paused', pausedReasonCode: 'owner_paused' });
  });

  it('a system resume never overwrites a concurrent owner relabel', () => {
    const p = twoHandles();
    p.B.machine.transition(
      'm1',
      { state: 'paused', pausedReason: { code: 'missions_disabled', message: 'x' } },
      'system',
    );
    const b = { err: null as string | null, committed: false };
    p.between(
      attemptB(b, () =>
        p.B.machine.transition(
          'm1',
          { pausedReason: { code: 'owner_paused', message: 'keep it paused' } },
          'cli',
        ),
      ),
    );
    p.A.machine.transition('m1', { state: 'active' }, 'system');
    expect(b.err).toMatch(LOCKED);
    if (b.committed)
      expect(p.row()).toMatchObject({ state: 'paused', pausedReasonCode: 'owner_paused' });
    // After A's commit the owner can still pause; that pause is the final row.
    p.B.machine.transition('m1', ownerPause, 'cli');
    expect(p.row()).toMatchObject({ state: 'paused', pausedReasonCode: 'owner_paused' });
  });

  it('a port write that loses to another handle leaves no level or mode events', () => {
    const p = twoHandles();
    const b = { err: null as string | null, committed: false };
    const narrow = () =>
      p.B.charterPort.applyCharter('m1', {
        actor: 'cli',
        level: 0,
        mode: 'standard',
        expectedRowSha: 's1',
        columns: { personalityId: 'engineer', title: 't', charterSha256: 's2' },
      });
    p.between(attemptB(b, narrow));
    const raise = () =>
      p.A.charterPort.applyCharter('m1', {
        actor: 'cli',
        level: 4,
        mode: 'yolo',
        expectedRowSha: 's1',
        columns: { personalityId: 'engineer', title: 't', charterSha256: 's3' },
      });
    const err = thrown(raise);
    expect(b.err).toMatch(LOCKED);
    // Every level_changed event names the level the row really has (no phantom event of a lost write).
    const levelEvents = p.b.listEvents('m1').filter((e) => e.kind === 'level_changed');
    const last = levelEvents.at(-1);
    if (last !== undefined) expect(JSON.parse(last.payloadJson).to).toBe(p.row().level);
    if (err !== null) {
      expect(p.row()).toMatchObject({
        level: b.committed ? 0 : 1,
        charterSha256: b.committed ? 's2' : 's1',
      });
    } else {
      expect(p.row()).toMatchObject({ level: 4, mode: 'yolo', charterSha256: 's3' });
    }
  });
});

describe('SF-1: a refused or failed write rolls back its events', () => {
  const raiseInput = {
    actor: 'cli',
    level: 4,
    mode: 'yolo',
    expectedRowSha: 's1',
    columns: { personalityId: 'engineer', title: 't', charterSha256: 's3' },
  } as const;

  it('an update that matches nothing throws and leaves no event', () => {
    const p = twoHandles();
    const lost = {
      getMission: (id: string) => p.a.getMission(id),
      updateMission: () => null,
      findBacklogByGoalId: (g: string) => p.a.findBacklogByGoalId(g),
      listMissions: (f?: Parameters<typeof p.a.listMissions>[0]) => p.a.listMissions(f),
      listBacklog: (m: string, s?: Parameters<typeof p.a.listBacklog>[1]) => p.a.listBacklog(m, s),
      setBacklogState: (...a: Parameters<typeof p.a.setBacklogState>) => p.a.setBacklogState(...a),
      listEvents: (m: string) => p.a.listEvents(m),
      atomic: <T>(fn: () => T): T => p.a.atomic(fn),
    };
    const { charterPort } = createStack(lost, p.a);
    const before = p.b.listEvents('m1').length;
    expect(thrown(() => charterPort.applyCharter('m1', raiseInput))).toMatch(/charter_conflict/);
    expect(p.b.listEvents('m1')).toHaveLength(before);
    expect(p.row()).toMatchObject({ level: 1, mode: 'standard', charterSha256: 's1' });
  });

  it('an update that throws leaves no event', () => {
    const p = twoHandles();
    const broken = {
      getMission: (id: string) => p.a.getMission(id),
      updateMission: () => {
        throw new Error('disk full');
      },
      findBacklogByGoalId: (g: string) => p.a.findBacklogByGoalId(g),
      listMissions: (f?: Parameters<typeof p.a.listMissions>[0]) => p.a.listMissions(f),
      listBacklog: (m: string, s?: Parameters<typeof p.a.listBacklog>[1]) => p.a.listBacklog(m, s),
      setBacklogState: (...a: Parameters<typeof p.a.setBacklogState>) => p.a.setBacklogState(...a),
      listEvents: (m: string) => p.a.listEvents(m),
      atomic: <T>(fn: () => T): T => p.a.atomic(fn),
    };
    const { charterPort } = createStack(broken, p.a);
    const before = p.b.listEvents('m1').length;
    expect(thrown(() => charterPort.applyCharter('m1', raiseInput))).toBe('disk full');
    expect(p.b.listEvents('m1')).toHaveLength(before);
  });
});

function createStack(store: MissionStateMachineDeps['store'], real: SQLiteMissionStore) {
  return createMissionStateMachine({
    store,
    audit: new MissionAudit(createMissionAuditView(real), { newId: () => `x${Math.random()}` }),
  });
}
