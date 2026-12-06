import { createHash, randomUUID } from 'node:crypto';
import { redactString } from '@ethosagent/safety-redact';
import type {
  Mission,
  MissionReport,
  MissionReportKind,
  MissionStoreNoUpdate,
} from '@ethosagent/types';
import type { MissionAudit } from './audit';
import { collectMissionFacts, missionReportIsEmpty, renderMissionFacts } from './facts';

/** Where a report goes: the owner's own clients, or one external chat. */
export type MissionOwnerChannel =
  | { kind: 'local' }
  | { kind: 'external'; platform: string; chatId: string };

/**
 * The one reader of `delivery.owner_channel`: `local`, or `<platform>:<chatId>` with both parts
 * non-empty, and nothing else (D19). `local` is its own value, never a platform: a bare word or a
 * half pair returns `null`, so a typo is refused instead of silently dropping reports. The charter
 * schema (`charter.ts`, `OwnerChannel`) calls this, so the two cannot drift. Pinned by
 * `mission-local-channel.test.ts`.
 */
export function parseMissionOwnerChannel(raw: string): MissionOwnerChannel | null {
  if (raw === 'local') return { kind: 'local' };
  const at = raw.indexOf(':');
  if (at <= 0 || at === raw.length - 1) return null;
  return { kind: 'external', platform: raw.slice(0, at), chatId: raw.slice(at + 1) };
}

/**
 * What a report send needs from the gateway: `Gateway.notifyTrackedOutcome`. `false`: nothing
 * durable was written, so a retry is safe. `'owed'`: the send failed but the delivery ledger holds
 * a `pending` row its sweep re-sends, so a retry would double it. Same contract as the initiative
 * digest's `DigestNotify` (packages/wiring/src/initiative-runtime.ts).
 */
export type MissionNotify = (
  target: { platform: string; chatId: string },
  text: string,
) => Promise<boolean | 'held' | 'owed'>;

/**
 * One report turn: a private-audience AgentLoop turn on the owning personality with no tools. The
 * runner does not import the loop; wiring binds this port (`createMissionReportTurn`). `text` is the
 * only prompt input: the personality's own prompt is the system prompt, unchanged.
 */
export interface MissionReportTurnInput {
  personalityId: string;
  sessionKey: string;
  userId: string;
  /** `renderMissionFacts`: the turn's first user message. */
  text: string;
  /** Always the owner's private audience (D19). */
  roomAudience: 'private';
}
/** The slice of `AgentEvent` the reporter reads. `AgentEvent` is assignable to it. */
export interface MissionReportTurnEvent {
  type: string;
  text?: string;
  error?: string;
  code?: string;
}
export interface MissionReportTurnPort {
  /** The reporter drains the returned iterator to exhaustion, `done` included. */
  runTurn(input: MissionReportTurnInput): AsyncIterable<MissionReportTurnEvent>;
}

type ReporterStore = Pick<
  MissionStoreNoUpdate,
  | 'getMission'
  | 'listEvents'
  | 'listActions'
  | 'listBacklog'
  | 'listReports'
  | 'insertReport'
  | 'settleReport'
>;

export interface MissionReporterDeps {
  store: ReporterStore;
  /** Reports write a `report` event through the single event writer. */
  audit: Pick<MissionAudit, 'append'>;
  turn: MissionReportTurnPort;
  /** Read at send time: the gateway binds after the runtime is composed. `undefined` means none yet. */
  notify: () => MissionNotify | undefined;
  now: () => Date;
  /** The zone `cadence.report` is read in when the charter names none (or an unknown one). */
  timeZone: () => string;
  newId?: () => string;
  /** A delivery that could not be confirmed, or a turn that failed. Should not throw. */
  onError: (missionId: string, err: unknown) => void;
}

/** The charter fields the reporter reads. */
export interface MissionReportCharter {
  cadence?: { report?: string | undefined; timezone?: string | undefined } | undefined;
  delivery?: { owner_channel: string } | undefined;
}

export type ComposeResult =
  | { state: 'none' }
  | { state: 'skipped_empty'; report: MissionReport }
  | { state: 'failed'; report: MissionReport }
  | { state: 'composed'; report: MissionReport };

const HH_MM = /^(\d{1,2}):(\d{2})$/;

function validZone(zone: string | undefined): string | undefined {
  if (zone === undefined) return undefined;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: zone });
    return zone;
  } catch {
    return undefined;
  }
}

/** `YYYY-MM-DD` of `now` on the wall clock of `timeZone`: the once-a-day key. */
function localDay(now: Date, timeZone: string): string {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(now);
}

function minuteOfDay(now: Date, timeZone: string): number {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone,
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(now);
  const get = (type: string): number => Number(parts.find((p) => p.type === type)?.value ?? 0);
  return get('hour') * 60 + get('minute');
}

function dueMinutes(hhmm: string): number | null {
  const m = HH_MM.exec(hhmm.trim());
  if (!m) return null;
  const [h, min] = [Number(m[1]), Number(m[2])];
  return h < 24 && min < 60 ? h * 60 + min : null;
}

/**
 * Tell: composes a mission's report and delivers it. The single owner of `reports` rows
 * (`reporter.test.ts`, "single owner: reports"). Called by the mission tick, which holds the
 * missions write lock, so every write here is under it.
 *
 * - Voice: one AgentLoop turn on the owning personality with no tools; its prompt is the system
 *   prompt, the facts (`renderMissionFacts`) the first user message (`mission-report-prompt.test.ts`,
 *   `packages/wiring/src/__tests__/mission-report-turn.test.ts`). The reporter drains the turn.
 * - Silence: the report row is the day marker and is written BEFORE the empty check; an empty day
 *   stores `skipped_empty` and returns before any LLM call or send (`mission-report-silent.test.ts`).
 *   `cadence.report: on_change` stores no row for an empty tick (`mission-report-on-change.test.ts`).
 * - Delivery: `local` stores the report as sent with `delivery_ref = 'local'` and calls no adapter;
 *   an external channel goes through `notify`. `'owed'` keeps the report `owed` (the delivery ledger
 *   owns the retry); `false` or a throw leaves it `composed` with its body, and the next tick
 *   re-sends that body without a second LLM call (`reporter.test.ts`).
 * - The body is redacted before it is stored or sent.
 * Limitations: a turn that keeps failing is retried every tick, spending a turn each time; a retry
 * after a failed turn composes fresh facts under the old row's `facts_json`; the report holds the
 * missions write lock for the length of its LLM turn; a mission with no `cadence.report` has no
 * scheduled report.
 */
export class MissionReporter {
  readonly #deps: MissionReporterDeps;
  readonly #newId: () => string;

  constructor(deps: MissionReporterDeps) {
    this.#deps = deps;
    this.#newId = deps.newId ?? randomUUID;
  }

  /**
   * Reports for one active mission when its cadence says so. Returns the report row it composed or
   * delivered, or `null` when nothing was due. Throws only on an unexpected failure (the runner
   * reports it and goes on).
   */
  async maybeReport(
    mission: Mission,
    charter: MissionReportCharter,
  ): Promise<MissionReport | null> {
    const cadence = charter.cadence?.report;
    if (cadence === undefined) return null;
    const channelRaw = charter.delivery?.owner_channel ?? 'local';
    const channel = parseMissionOwnerChannel(channelRaw);
    if (channel === null) {
      this.#deps.onError(mission.id, new Error(`owner_channel "${channelRaw}" is not usable`));
      return null;
    }
    // Nothing to send with: leave no marker, so a later tick (once the gateway is up) can report.
    if (channel.kind === 'external' && this.#deps.notify() === undefined) return null;
    const now = this.#deps.now();
    const zone = validZone(charter.cadence?.timezone) ?? this.#deps.timeZone();
    const reports = this.#deps.store.listReports(mission.id, 'daily');
    const pending = reports.filter((r) => r.state === 'composed').at(-1);
    if (pending === undefined && cadence !== 'on_change') {
      const due = dueMinutes(cadence);
      if (due === null || minuteOfDay(now, zone) < due) return null;
      const day = localDay(now, zone);
      const done = reports.some(
        (r) => r.periodEnd !== null && localDay(new Date(r.periodEnd), zone) === day,
      );
      if (done) return null;
    }
    const composed = await this.#compose(mission, { markEmpty: cadence !== 'on_change' });
    if (composed.state === 'composed') return this.deliver(composed.report, channelRaw);
    return composed.state === 'none' ? null : composed.report;
  }

  /** Composes the report for the period since the last one. Writes the day marker first. */
  async compose(missionId: string): Promise<ComposeResult> {
    const mission = this.#deps.store.getMission(missionId);
    if (mission === null) throw new Error(`mission_not_found: ${missionId}`);
    return this.#compose(mission, { markEmpty: true });
  }

  async #compose(mission: Mission, opts: { markEmpty: boolean }): Promise<ComposeResult> {
    const { store } = this.#deps;
    const reports = store.listReports(mission.id, 'daily');
    const pending = reports.filter((r) => r.state === 'composed').at(-1);
    // A composed report with its body is waiting on delivery only: no second turn.
    if (pending?.bodyMd) return { state: 'composed', report: pending };
    const last = reports.filter((r) => r.state !== 'composed' && r.periodEnd !== null).at(-1);
    // The first window opens a millisecond before the mission row, so its first events count.
    const since = last?.periodEnd ?? new Date(Date.parse(mission.createdAt) - 1).toISOString();
    const until = this.#deps.now().toISOString();
    const facts = collectMissionFacts(store, mission.id, since, until);
    if (facts === null) throw new Error(`mission_not_found: ${mission.id}`);
    const empty = missionReportIsEmpty(facts);
    let row = pending;
    if (row === undefined) {
      if (empty && !opts.markEmpty) return { state: 'none' };
      const factsJson = JSON.stringify(facts);
      // The marker: written BEFORE the empty check returns and before any LLM call or send.
      row = store.insertReport({
        id: this.#newId(),
        missionId: mission.id,
        kind: 'daily' satisfies MissionReportKind,
        periodStart: since,
        periodEnd: until,
        factsJson,
        factsSha256: createHash('sha256').update(factsJson).digest('hex'),
        state: empty ? 'skipped_empty' : 'composed',
      });
      if (empty) return { state: 'skipped_empty', report: row };
    }
    const body = await this.#runTurn(mission, row.id, renderMissionFacts(facts));
    if (body === null) return { state: 'failed', report: row };
    const settled = store.settleReport(row.id, { state: 'composed', bodyMd: body });
    return { state: 'composed', report: settled ?? row };
  }

  /** Drains one report turn; the redacted body, or `null` after reporting why there is none. */
  async #runTurn(mission: Mission, reportId: string, text: string): Promise<string | null> {
    let streamed = '';
    let done: string | undefined;
    let failure: string | undefined;
    try {
      const events = this.#deps.turn.runTurn({
        personalityId: mission.personalityId,
        sessionKey: `mission:${mission.id}:report:${reportId}`,
        userId: `mission:${mission.id}`,
        text,
        roomAudience: 'private',
      });
      // Drain to exhaustion: `done` is the answer, not the end of the turn.
      for await (const event of events) {
        if (event.type === 'text_delta' && typeof event.text === 'string') streamed += event.text;
        else if (event.type === 'done' && typeof event.text === 'string') done = event.text;
        else if (event.type === 'error') failure ??= event.error ?? event.code ?? 'turn_error';
      }
    } catch (err) {
      failure ??= err instanceof Error ? err.message : String(err);
    }
    const body = (done ?? streamed).trim();
    if (failure !== undefined || body === '') {
      this.#deps.onError(
        mission.id,
        new Error(`report turn failed: ${failure ?? 'the personality returned no text'}`),
      );
      return null;
    }
    return redactString(body);
  }

  /**
   * Hands a composed report to its channel. Returns the settled row, or the row unchanged when it
   * is not deliverable now (no body, already final, no sender bound, or a send that wrote nothing
   * durable and will be retried).
   */
  async deliver(report: MissionReport, ownerChannel: string): Promise<MissionReport> {
    const body = report.bodyMd;
    if (report.state !== 'composed' || !body) return report;
    const channel = parseMissionOwnerChannel(ownerChannel);
    if (channel === null) {
      this.#deps.onError(
        report.missionId,
        new Error(`owner_channel "${ownerChannel}" is not usable`),
      );
      return report;
    }
    if (channel.kind === 'local') {
      return this.#settle(report, { state: 'sent', deliveryRef: 'local' });
    }
    const notify = this.#deps.notify();
    if (notify === undefined) return report;
    const ref = `${channel.platform}:${channel.chatId}`;
    let result: boolean | 'held' | 'owed' | undefined;
    let thrown: unknown;
    try {
      result = await notify({ platform: channel.platform, chatId: channel.chatId }, body);
    } catch (err) {
      thrown = err;
    }
    if (result === 'owed') {
      // The ledger row is durable and its sweep re-sends: keep the report, never retry here.
      this.#deps.onError(
        report.missionId,
        new Error(`report ${report.id} was not confirmed; the delivery ledger owns the retry`),
      );
      return this.#settle(report, { state: 'owed', deliveryRef: ref });
    }
    if (thrown !== undefined || result === false || result === undefined) {
      this.#deps.onError(
        report.missionId,
        thrown ?? new Error(`report ${report.id} was not delivered; retrying next tick`),
      );
      return report;
    }
    return this.#settle(report, { state: 'sent', deliveryRef: ref });
  }

  #settle(
    report: MissionReport,
    to: { state: 'sent' | 'owed'; deliveryRef: string },
  ): MissionReport {
    const settled =
      this.#deps.store.settleReport(report.id, {
        state: to.state,
        deliveryRef: to.deliveryRef,
        ...(to.state === 'sent' ? { sentAt: this.#deps.now().toISOString() } : {}),
      }) ?? report;
    this.#deps.audit.append({
      missionId: report.missionId,
      kind: 'report',
      actor: 'system',
      payload: {
        report_id: report.id,
        report_kind: report.kind,
        state: to.state,
        facts_sha256: report.factsSha256,
        delivery_ref: to.deliveryRef,
      },
    });
    return settled;
  }
}
