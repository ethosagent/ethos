import { SQLiteMissionStore } from '@ethosagent/mission-store';
import { InMemoryStorage } from '@ethosagent/storage-fs';
import type { Mission, MissionReport } from '@ethosagent/types';
import { MissionCharterService } from '../charter-service';
import { MissionRunner } from '../runner';
import { createMissionStateMachine } from '../state-machine';
import { createMissionAuditView, createMissionStoreView } from '../store-view';
import { MissionAudit } from '../tell/audit';
import {
  type MissionNotify,
  MissionReporter,
  type MissionReportTurnEvent,
  type MissionReportTurnInput,
} from '../tell/reporter';
import { charterDoc, DATA_DIR, fakeProbes, OPEN_CONSTITUTION, OWNER, yamlOf } from './fixtures';

export const DAY1 = Date.parse('2026-12-01T00:00:00Z');
export const HOUR = 3_600_000;
export const DAY = 24 * HOUR;

export interface ReporterSetupOptions {
  /** Charter `cadence`; default `{ report: '08:30', timezone: 'UTC' }`. */
  cadence?: Record<string, unknown>;
  /** Charter `delivery.owner_channel`; omit the key with `null`. Default `telegram:42`. */
  channel?: string | null;
  /** What the fake turn answers with. */
  body?: string | (() => string);
  /** Scripted events instead of one `done` carrying `body`. */
  events?: (n: number) => MissionReportTurnEvent[];
  /** Notify outcome per call. `'none'` binds no notify at all. */
  notify?: 'none' | ((text: string, n: number) => ReturnType<MissionNotify>);
  /** The reporter's fallback zone. */
  hostZone?: string;
  /** Replaces the fake turn: `n` counts calls from 1. */
  turn?: (n: number, input: MissionReportTurnInput) => AsyncIterable<MissionReportTurnEvent>;
  ownerDm?: (platform: string, chatId: string) => boolean;
  defaultReportTime?: (missionId: string) => Promise<string | undefined>;
  turnTimeoutMs?: number;
  notifyTimeoutMs?: number;
}

/** The whole Tell stack over a real in-memory store whose clock the test moves. */
export async function reporterSetup(opts: ReporterSetupOptions = {}) {
  const clock = { ms: DAY1 };
  const store = new SQLiteMissionStore(':memory:', { now: () => clock.ms });
  let n = 0;
  const audit = new MissionAudit(createMissionAuditView(store), { newId: () => `e${++n}` });
  const { machine, charterPort } = createMissionStateMachine({ store, audit });
  const view = createMissionStoreView(store);
  const storage = new InMemoryStorage();
  const service = new MissionCharterService({
    storage,
    dataDir: DATA_DIR,
    store: view,
    audit,
    machine,
    charterPort,
    constitution: async () => OPEN_CONSTITUTION,
    probes: fakeProbes(),
    defaultSandboxProvider: async () => 'e2b',
    now: () => new Date(clock.ms),
    maxAvailableLevel: 4,
  });
  const doc = charterDoc({
    id: 'm1',
    level: 0,
    cadence: opts.cadence ?? { report: '08:30', timezone: 'UTC' },
    ...(opts.channel === null
      ? {}
      : { delivery: { owner_channel: opts.channel ?? 'telegram:42' } }),
  });
  const saved = await service.save({ yaml: yamlOf(doc), actor: OWNER });
  if (!saved.ok) throw new Error(saved.message);
  const row = (): Mission => {
    const m = store.getMission('m1');
    if (m === null) throw new Error('missing');
    return m;
  };
  machine.transition(
    'm1',
    { state: 'active', expectedCharterSha256: row().charterSha256 },
    OWNER.id,
  );

  const turns: MissionReportTurnInput[] = [];
  const drained = { count: 0 };
  const sent: Array<{ target: { platform: string; chatId: string }; text: string }> = [];
  const errors: unknown[] = [];
  const bodyOf = (): string =>
    typeof opts.body === 'function'
      ? opts.body()
      : (opts.body ?? 'All quiet, and I shipped a thing.');
  const turn = {
    runTurn(input: MissionReportTurnInput): AsyncIterable<MissionReportTurnEvent> {
      turns.push(input);
      const call = turns.length;
      if (opts.turn) return opts.turn(call, input);
      const events = opts.events?.(call) ?? [{ type: 'done', text: bodyOf() }];
      return (async function* () {
        for (const e of events) yield e;
        drained.count++;
      })();
    },
  };
  let notifyCalls = 0;
  const script = opts.notify;
  const notify: MissionNotify | undefined =
    script === 'none'
      ? undefined
      : async (target, text) => {
          sent.push({ target, text });
          notifyCalls++;
          return script ? script(text, notifyCalls) : true;
        };
  const reporter = new MissionReporter({
    store: view,
    audit,
    turn,
    notify: () => notify,
    now: () => new Date(clock.ms),
    timeZone: () => opts.hostZone ?? 'UTC',
    newId: (() => {
      let r = 0;
      return () => `r${++r}`;
    })(),
    onError: (_m, err) => errors.push(err),
    ...(opts.ownerDm ? { ownerDm: opts.ownerDm } : {}),
    ...(opts.defaultReportTime ? { defaultReportTime: opts.defaultReportTime } : {}),
    ...(opts.turnTimeoutMs !== undefined ? { turnTimeoutMs: opts.turnTimeoutMs } : {}),
    ...(opts.notifyTimeoutMs !== undefined ? { notifyTimeoutMs: opts.notifyTimeoutMs } : {}),
  });
  const charter = {
    cadence: doc.cadence as { report?: string; timezone?: string } | undefined,
    delivery: doc.delivery as { owner_channel: string } | undefined,
  };
  const reports = (): MissionReport[] => view.listReports('m1');
  /** Moves the clock to `day` (0 = 2026-12-01) at `hh:mm` UTC. */
  const at = (day: number, hhmm: string): void => {
    const [h, m] = hhmm.split(':').map(Number);
    clock.ms = DAY1 + day * DAY + (h ?? 0) * HOUR + (m ?? 0) * 60_000;
  };
  const shipped = (title: string): void => {
    audit.append({ missionId: 'm1', kind: 'action', actor: 'mission:m1', payload: { title } });
  };
  return {
    store,
    storage,
    view,
    audit,
    machine,
    service,
    reporter,
    charter,
    row,
    reports,
    at,
    clock,
    shipped,
    turns,
    drained,
    sent,
    errors,
    runner: (extra: Partial<ConstructorParameters<typeof MissionRunner>[0]> = {}) =>
      new MissionRunner({
        store: view,
        machine,
        audit,
        charters: service,
        constitution: async () => OPEN_CONSTITUTION,
        goals: { create: async () => ({ id: 'g' }) },
        estimateUsd: () => 1,
        onError: (_m, err) => errors.push(err),
        ...extra,
      }),
  };
}
