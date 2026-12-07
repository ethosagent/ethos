// `ethos missions export` v2: the ledger rows the P6 exit checks need (reservations, caps, wakeups,
// goal attempts and evidence) in the one JSON document. Setup in missions-cli-fixtures.ts.

import { describe, expect, it } from 'vitest';
import { runMissionsCommand } from '../missions';
import { activate, dataDir, env, run, seed, standalone, storage } from './missions-cli-fixtures';

const RESERVATION = {
  id: 'res1',
  missionId: 'habit-coach',
  day: '2026-12-01',
  reservedUsd: 2,
  holder: 'pid:1:tok',
  holderPid: 1,
  holderToken: 'tok',
  state: 'spent',
  spentUsd: 1.5,
  createdAt: '2026-12-01T10:00:00.000Z',
  expiresAt: '2026-12-01T10:30:00.000Z',
};
const WAKEUP = {
  id: 'w1',
  missionId: 'habit-coach',
  source: 'owner',
  reason: 'new idea',
  fireAt: '2026-12-01T10:05:00.000Z',
  eventRef: null,
  reservationId: 'res1',
  state: 'fired',
  createdByEventId: 'ev1',
  createdAt: '2026-12-01T10:04:00.000Z',
  firedAt: '2026-12-01T10:05:01.000Z',
};
const EXTRAS = {
  caps: { dayUsd: 5, globalDayUsd: 50 },
  goals: [
    {
      goalId: 'g1',
      itemId: 'b1',
      status: 'completed',
      attempts: [],
      evidence: [],
    },
  ],
};

function withLedgerRows() {
  const missions: Parameters<typeof runMissionsCommand>[1]['missions'] = {
    ...standalone.missions,
    open: async () => {
      const { view } = await standalone.missions.open();
      return {
        view: {
          ...view,
          listReservations: () => [RESERVATION] as ReturnType<typeof view.listReservations>,
          listWakeups: () => [WAKEUP] as ReturnType<typeof view.listWakeups>,
        },
      };
    },
    exportExtras: async () => EXTRAS,
  };
  return (...args: string[]) => runMissionsCommand(args, { missions, storage, dataDir, env });
}

describe('ethos missions export, version 2', () => {
  it('carries exportVersion 2 and every v1 key, with empty ledgers for a fresh mission', async () => {
    await seed();
    await activate();
    const doc = JSON.parse((await run('export', 'habit-coach')).raw ?? '');
    expect(doc).toMatchObject({
      exportVersion: 2,
      mission: { id: 'habit-coach' },
      reservations: [],
      wakeups: [],
      caps: { dayUsd: 0, globalDayUsd: 50 },
      goals: [],
    });
    for (const k of ['versions', 'milestones', 'backlog', 'reports', 'actions', 'events']) {
      expect(Array.isArray(doc[k]), k).toBe(true);
    }
  });

  it('exports reservations without the holder, wakeups, caps and goals from the stores', async () => {
    await seed();
    const out = await withLedgerRows()('export', 'habit-coach');
    const doc = JSON.parse(out.raw ?? '');
    expect(doc.reservations).toEqual([
      {
        id: 'res1',
        state: 'spent',
        reservedUsd: 2,
        spentUsd: 1.5,
        createdAt: '2026-12-01T10:00:00.000Z',
        expiresAt: '2026-12-01T10:30:00.000Z',
        day: '2026-12-01',
      },
    ]);
    expect(doc.wakeups).toEqual([
      {
        id: 'w1',
        source: 'owner',
        reason: 'new idea',
        fireAt: '2026-12-01T10:05:00.000Z',
        eventRef: null,
        reservationId: 'res1',
        state: 'fired',
        createdAt: '2026-12-01T10:04:00.000Z',
        firedAt: '2026-12-01T10:05:01.000Z',
      },
    ]);
    expect(doc.caps).toEqual(EXTRAS.caps);
    expect(doc.goals).toEqual(EXTRAS.goals);
    expect(doc).not.toHaveProperty('usage');
  });

  it('still exports when the runtime offers no exportExtras (caps and goals are then null)', async () => {
    await seed();
    const { exportExtras: _drop, ...rest } = standalone.missions;
    const out = await runMissionsCommand(['export', 'habit-coach'], {
      missions: rest,
      storage,
      dataDir,
      env,
    });
    const doc = JSON.parse(out.raw ?? '');
    expect(doc).toMatchObject({ exportVersion: 2, caps: null, goals: null });
  });
});
