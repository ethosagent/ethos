// Task 5.3: ten missions at once. `missions.maxConcurrent` holds through a simulated week of activations,
// pauses and resumes, and one mission whose tick work hangs does not stop the other nine from ticking.
// (The wake drain, the budget market and the week of caps are pinned in
// `packages/wiring/src/__tests__/compose-missions-many.test.ts`.)
import { SQLiteMissionStore } from '@ethosagent/mission-store';
import { describe, expect, it } from 'vitest';
import { MissionRunner } from '../runner';
import { createMissionStateMachine } from '../state-machine';
import { createMissionAuditView, createMissionStoreView } from '../store-view';
import { MissionAudit } from '../tell/audit';
import { OPEN_CONSTITUTION } from './fixtures';

const SHA = 'a'.repeat(64);
const ids = Array.from({ length: 10 }, (_, i) => `m${i + 1}`);

function ten() {
  const store = new SQLiteMissionStore(':memory:');
  for (const id of ids) {
    store.insertMission({
      id,
      personalityId: 'engineer',
      title: id,
      charterPath: `missions/${id}/charter.yaml`,
      charterSha256: SHA,
      level: 1,
      mode: 'standard',
      traceId: `trace-${id}`,
    });
  }
  let n = 0;
  const audit = new MissionAudit(createMissionAuditView(store), { newId: () => `e${++n}` });
  const { machine } = createMissionStateMachine({ store, audit });
  const activate = (id: string, maxActive?: number) =>
    machine.transition(
      id,
      {
        state: 'active',
        ...(id.length > 0 && store.getMission(id)?.state === 'draft'
          ? { expectedCharterSha256: SHA }
          : {}),
        ...(maxActive !== undefined ? { maxActive } : {}),
      },
      'web:admin',
    );
  const pause = (id: string) =>
    machine.transition(
      id,
      { state: 'paused', pausedReason: { code: 'owner_paused', message: 'away' } },
      'web:admin',
    );
  const active = () => store.listMissions({ state: 'active' }).length;
  return { store, audit, machine, activate, pause, active };
}

describe('missions.maxConcurrent across ten missions', () => {
  it('never lets more than the ceiling be active through a week of activations, pauses and resumes', () => {
    const CEILING = 4;
    const t = ten();
    let refused = 0;
    let peak = 0;
    // 7 days, a change every 5 minutes: each step tries to flip one mission (pause if active, else activate).
    for (let i = 0; i < 7 * 288; i++) {
      const id = ids[(i * 7) % ids.length] ?? 'm1';
      const state = t.store.getMission(id)?.state;
      try {
        if (state === 'active') t.pause(id);
        else t.activate(id, CEILING);
      } catch (err) {
        if (!(err instanceof Error) || !err.message.startsWith('max_concurrent_reached')) throw err;
        refused += 1;
      }
      peak = Math.max(peak, t.active());
      expect(t.active()).toBeLessThanOrEqual(CEILING);
    }
    expect(refused).toBeGreaterThan(0); // the ceiling bit
    expect(peak).toBe(CEILING); // and it was reached, not just never approached
  });
});

describe('a mission whose tick work hangs', () => {
  function runnerOver(t: ReturnType<typeof ten>, opts: { tickTimeoutMs: number; hang: string[] }) {
    const errors: Array<[string, string]> = [];
    const seen: string[] = [];
    const runner = new MissionRunner({
      store: createMissionStoreView(t.store),
      machine: t.machine,
      audit: t.audit,
      charters: {
        revalidate: async (id: string) => {
          seen.push(id);
          if (opts.hang.includes(id)) await new Promise<void>(() => {});
          return { ok: false, code: 'mission_not_found', message: id };
        },
      },
      constitution: async () => OPEN_CONSTITUTION,
      goals: { create: async () => ({ id: 'g' }) },
      estimateUsd: () => 1,
      onError: (id, err) => errors.push([id, err instanceof Error ? err.message : String(err)]),
      tickTimeoutMs: opts.tickTimeoutMs,
    });
    return { runner, errors, seen };
  }
  const settled = <T>(p: Promise<T>) =>
    Promise.race([p, new Promise<'hung'>((r) => setTimeout(() => r('hung'), 1500))]);

  it('does not stop the other nine missions from ticking', async () => {
    const t = ten();
    for (const id of ids) t.activate(id);
    const { runner, errors } = runnerOver(t, { tickTimeoutMs: 50, hang: ['m1'] });
    const out = await settled(runner.tick());
    expect(out).not.toBe('hung');
    if (out === 'hung') return;
    expect(out.missions.map((m) => m.id).sort()).toEqual([...ids].sort());
    expect(out.missions.find((m) => m.id === 'm1')?.outcome).toBe('error');
    expect(errors.find(([id]) => id === 'm1')?.[1]).toMatch(/^tick_timeout/);
    expect(out.missions.filter((m) => m.code === 'mission_not_found')).toHaveLength(9);
  });

  it('does not start a second run for a mission whose first is still hung', async () => {
    const t = ten();
    for (const id of ids) t.activate(id);
    const { runner, seen } = runnerOver(t, { tickTimeoutMs: 50, hang: ['m1'] });
    await settled(runner.tick());
    const out = await settled(runner.tick());
    expect(out).not.toBe('hung');
    expect(seen.filter((id) => id === 'm1')).toHaveLength(1); // the hung work is still running: not started again
    if (out !== 'hung') expect(out.missions.find((m) => m.id === 'm1')?.code).toBe('tick_running');
  });
});
