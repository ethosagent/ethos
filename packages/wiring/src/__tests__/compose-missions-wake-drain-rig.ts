// Shared rig for the wake-drain tests (compose-missions-wake-drain.test.ts and
// compose-missions-wake-drain-timeout.test.ts): a real ledger, state machine and wake queue with a
// scripted woken turn.
import { WakeQueue } from '@ethosagent/mission-runner';
import type { Mission, MissionStoreNoUpdate } from '@ethosagent/types';
import {
  ledgerSetup,
  ROOMY,
} from '../../../../extensions/mission-runner/src/__tests__/ledger-fixtures';
import { createMissionStateMachine } from '../../../../extensions/mission-runner/src/state-machine';
import { createMissionStoreView } from '../../../../extensions/mission-runner/src/store-view';
import { createWakeSettler } from '../compose-missions-wake';
import {
  createWakeDrain,
  type WakeTurnEvent,
  type WakeTurnInput,
} from '../compose-missions-wake-drain';

export const HOUR = 60 * 60 * 1000;
export const CI = { kind: 'git', event: 'ci_failed' } as const;

export type Script = (
  input: WakeTurnInput,
  advance: (ms: number) => void,
) => AsyncIterable<WakeTurnEvent>;

export const plain: Script = () =>
  (async function* () {
    yield { type: 'text_delta' };
    yield { type: 'done' };
  })();

export function rig(
  opts: {
    paused?: boolean;
    caps?: { dayUsd: number; globalDayUsd: number };
    script?: Script;
    maxConcurrent?: number;
    timeoutMs?: number;
    abortGraceMs?: number;
    signal?: AbortSignal;
  } = {},
) {
  const s = ledgerSetup({ caps: opts.caps ?? ROOMY });
  const { machine } = createMissionStateMachine({ store: s.store, audit: s.audit });
  // `m2` is active too, for the tests of the process-wide cap (a mission holds one slot at a time).
  for (const id of ['m1', 'm2']) {
    machine.transition(id, { state: 'active', expectedCharterSha256: 'a'.repeat(64) }, 'web:admin');
  }
  let n = 0;
  const queue = new WakeQueue({
    store: createMissionStoreView(s.store),
    audit: s.audit,
    budget: s.budget,
    triggers: async () => [CI],
    selfSchedule: async () => ({ maxPending: 5, endsOn: '2026-12-31' }),
    estimateUsd: () => 1,
    newId: () => `w${++n}`,
    now: () => s.clock.t,
  });
  const base = createMissionStoreView(s.store);
  const level = { v: 1 as 0 | 1 };
  const withLevel = (m: Mission | null): Mission | null =>
    m === null ? null : { ...m, level: level.v };
  const view: Pick<
    MissionStoreNoUpdate,
    'listMissions' | 'getMission' | 'listEvents' | 'getReservation'
  > = {
    listMissions: (f) => base.listMissions(f).map((m) => withLevel(m) as Mission),
    getMission: (id) => withLevel(base.getMission(id)),
    listEvents: (id) => base.listEvents(id),
    getReservation: (id) => base.getReservation(id),
  };
  const turns: WakeTurnInput[] = [];
  const drained: string[] = [];
  const warnings: string[] = [];
  const tracked: Promise<void>[] = [];
  const script = opts.script ?? plain;
  const advance = (ms: number) => {
    s.clock.t += ms;
  };
  const settle = createWakeSettler({
    built: () => ({ view: base, audit: s.audit, act: { budget: s.budget } }),
    withLock: async (fn) => ({ held: true, value: await fn() }),
    warn: (m) => warnings.push(m),
  });
  const drain = createWakeDrain({
    view: () => view,
    queue: () => queue,
    turn: {
      runTurn: (input) => {
        turns.push(input);
        const events = script(input, advance);
        return (async function* () {
          yield* events;
          // Reached only when the consumer pulls past the last event: the turn tail ran.
          drained.push(input.sessionKey);
        })();
      },
    },
    settle,
    track: (p) => tracked.push(p),
    ...(opts.maxConcurrent !== undefined ? { maxConcurrent: opts.maxConcurrent } : {}),
    ...(opts.timeoutMs !== undefined ? { timeoutMs: opts.timeoutMs } : {}),
    ...(opts.abortGraceMs !== undefined ? { abortGraceMs: opts.abortGraceMs } : {}),
    signal: opts.signal ?? new AbortController().signal,
    warn: (m) => warnings.push(m),
  });
  const pause = (paused: boolean) =>
    s.audit.append({
      missionId: 'm1',
      kind: 'breaker',
      actor: paused ? 'mission:auto' : 'web:admin',
      payload: { class: 'deploy', paused, count: 3 },
    });
  if (opts.paused) pause(true);
  const states = async () => (await queue.recent('m1')).map((w) => [w.wakeupId, w.state]);
  const start = async () => (await drain.claimDue())();
  const tick = async () => {
    await start();
    await drain.idle();
  };
  return {
    ...s,
    queue,
    level,
    turns,
    drained,
    warnings,
    tracked,
    states,
    tick,
    start,
    drain,
    pause,
  };
}

export const selfWake = (at: number, reason = 'check the deploy') => ({
  missionId: 'm1',
  source: 'self' as const,
  reason,
  at: new Date(at).toISOString(),
});
export const eventWake = (reason = 'git ci_failed') => ({
  missionId: 'm1',
  source: 'event' as const,
  reason,
  trigger: CI,
  eventRef: `git:ci_failed:${reason}`,
});

/** A turn that waits on a gate it hands to the test. */
export function gated() {
  const gates: Array<() => void> = [];
  const script: Script = () =>
    (async function* () {
      await new Promise<void>((resolve) => gates.push(resolve));
      yield { type: 'done' };
    })();
  return { gates, script };
}
