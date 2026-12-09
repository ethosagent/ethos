// Task 2.5c: the tick runs the Act bridge for an active mission at level 1 and up, after the acting
// checks (posture, coding agent) pass; level 0 keeps the shadow bridge and never calls it.

import type { Mission, MissionCharter } from '@ethosagent/types';
import { describe, expect, it } from 'vitest';
import type { ActBridgeResult } from '../act/bridge';
import { MissionRunner } from '../runner';
import { charterDoc, OPEN_CONSTITUTION, yamlOf } from './fixtures';
import { runnerSetup } from './runner-fixtures';

const RESULT: ActBridgeResult = { adopted: [], rejected: [], waiting: [], goals: [] };

async function ticked(opts: { level: 0 | 1; posture?: 'ok' | 'local'; throws?: boolean }) {
  const s = runnerSetup();
  await s.activate(
    yamlOf(charterDoc({ id: 'm1', level: opts.level, grant: {}, workspace: { provider: 'e2b' } })),
    'm1',
  );
  const calls: Array<{ mission: Mission; charter: MissionCharter }> = [];
  const errors: unknown[] = [];
  const runner = new MissionRunner({
    store: s.store,
    machine: s.machine,
    audit: s.audit,
    charters: s.service,
    constitution: async () => OPEN_CONSTITUTION,
    goals: { create: async () => ({ id: 'g' }) },
    estimateUsd: () => 1,
    onError: (_id, err) => errors.push(err),
    posture: async () =>
      opts.posture === 'local' ? { ok: false, code: 'posture_local' } : { ok: true },
    act: {
      run: async (mission, charter) => {
        calls.push({ mission, charter });
        if (opts.throws) throw new Error('boom');
        return RESULT;
      },
    },
  });
  const result = await runner.tick();
  return { s, calls, errors, result };
}

describe('MissionRunner.tick runs the act bridge', () => {
  it('a level 1 mission calls the bridge once with its row and charter', async () => {
    const { calls, result } = await ticked({ level: 1 });
    expect(calls).toHaveLength(1);
    expect(calls[0]?.mission.id).toBe('m1');
    expect(calls[0]?.charter.level).toBe(1);
    expect(result.missions[0]).toMatchObject({ id: 'm1', outcome: 'acted' });
  });

  it('level 0 never calls it and keeps the shadow outcome', async () => {
    const { calls, result } = await ticked({ level: 0 });
    expect(calls).toHaveLength(0);
    expect(result.missions[0]).toMatchObject({ outcome: 'shadow' });
  });

  it('a refused posture pauses the mission and the bridge never runs', async () => {
    const { calls, s } = await ticked({ level: 1, posture: 'local' });
    expect(calls).toHaveLength(0);
    expect(s.store.getMission('m1')?.state).toBe('paused');
  });

  it('a bridge that throws is reported, the tick survives and the mission stays active', async () => {
    const { s, errors, result } = await ticked({ level: 1, throws: true });
    expect(errors).toHaveLength(1);
    expect(s.store.getMission('m1')?.state).toBe('active');
    expect(result.missions[0]?.id).toBe('m1');
  });
});
