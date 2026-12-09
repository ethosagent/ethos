// The mission goal port dedupes a start onto the goal already keyed to the item, but never onto one that ENDED:
// live 2026-12-09 (auth-flow-local) an ended goal handed back for a start was linked and then reported ended again.
// Enforcer: `createMissionGoalPort` (`ENDED_GOAL`, `ENDED_KEY_SKIPS`) in compose-missions-act.ts.

import { describe, expect, it } from 'vitest';
import { createMissionGoalPort } from '../compose-missions-act';

interface Row {
  id: string;
  origin: string;
  sourceSession: string;
  status: string;
}

function rig() {
  const rows: Row[] = [];
  const started: string[] = [];
  const store = {
    create: (input: { origin: string; sourceSession?: string | null }) => {
      const row = {
        id: `g${rows.length + 1}`,
        origin: input.origin,
        sourceSession: input.sourceSession ?? '',
        status: 'running',
      };
      rows.push(row);
      return { id: row.id };
    },
    list: () => [],
    findBySourceSession: (origin: string, sourceSession: string) =>
      rows.find((r) => r.origin === origin && r.sourceSession === sourceSession) ?? null,
  };
  const port = createMissionGoalPort(
    store as never,
    () => 'engineer',
    async (id) => {
      started.push(id);
    },
  );
  const start = (attempt?: number) =>
    port.create({
      ...(attempt !== undefined ? { attempt } : {}),
      missionId: 'm1',
      backlogItemId: 'i1',
      title: 'T',
      bodyMd: 'x',
      origin: 'mission:m1',
      userId: 'u1',
      workspaceKey: 'mission:m1',
      runner: { kind: 'native' },
      maxCostUsd: 1,
    });
  return { rows, started, start };
}

describe('createMissionGoalPort', () => {
  it('hands back an open goal keyed to the same attempt (crash between create and link)', async () => {
    const r = rig();
    const a = await r.start(2);
    const b = await r.start(2);
    expect(b.id).toBe(a.id);
    expect(r.rows).toHaveLength(1);
  });

  it('never hands back an ended goal: the next free key gets a new goal', async () => {
    const r = rig();
    const dead = await r.start(4);
    const orphan = await r.start(5);
    for (const row of r.rows) row.status = row.id === dead.id ? 'cancelled' : 'failed';
    const fresh = await r.start(4);
    expect([dead.id, orphan.id]).not.toContain(fresh.id);
    expect(r.rows.find((x) => x.id === fresh.id)?.sourceSession).toBe('backlog:i1:retry6');
  });

  it('refuses after too many ended keys rather than loop', async () => {
    const r = rig();
    for (let n = 0; n < 9; n++) await r.start(n);
    for (const row of r.rows) row.status = 'failed';
    await expect(r.start(0)).rejects.toThrow(/goal_keys_ended/);
  });
});
