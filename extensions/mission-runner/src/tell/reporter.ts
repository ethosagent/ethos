import { createHash, randomUUID } from 'node:crypto';
import { redactString } from '@ethosagent/safety-redact';
import type {
  Mission,
  MissionReport,
  MissionReportKind,
  MissionStoreNoUpdate,
} from '@ethosagent/types';
import type { MissionAudit } from './audit';
import {
  collectMissionFacts,
  missionReportIsEmpty,
  parseMissionFacts,
  renderMissionFacts,
} from './facts';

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

/** A turn or a send that failed this many times settles the report `failed` (final). */
export const MAX_REPORT_ATTEMPTS = 3;
/** How long one report turn may run before it counts as a failed attempt. */
export const REPORT_TURN_TIMEOUT_MS = 120_000;

/**
 * One report turn: an AgentLoop turn on the owning personality with no tools. The runner does not
 * import the loop; wiring binds this port (`createMissionReportTurn`). `text` is the only prompt
 * input: the personality's own prompt is the system prompt, with its tool definitions emptied (the
 * empty tools array is a different request prefix from the personality's other turns, so each report
 * misses the prompt cache once).
 *
 * There is no `userId`: web and CLI owner turns pass none, so the report's prompt prefix matches
 * theirs and no per-user injector (first contact) fires. Report sessions are keyed `mission:...`, which
 * `turnWasShared` (packages/core/src/chat-audience.ts) and `evaluateEligibility`
 * (extensions/memory-capture/src/eligibility.ts) refuse, so no learner reads them
 * (`packages/wiring/src/__tests__/mission-report-turn.test.ts`, "report sessions feed no learner").
 */
export interface MissionReportTurnInput {
  personalityId: string;
  sessionKey: string;
  /** `renderMissionFacts`: the turn's first user message. */
  text: string;
  /**
   * `private` only when the owner channel is `local` or the owner's own DM (`MissionReporterDeps.ownerDm`,
   * bound in build-agent-loop.ts to `channel_filter.<platform>.ownerUserId`); `shared` otherwise, so a
   * group or an unproven chat never gets private memory. Pinned by `reporter-audience.test.ts`.
   */
  roomAudience: 'private' | 'shared';
  /** Aborts on the turn timeout or runtime disposal. The reporter also stops waiting when it fires. */
  abortSignal: AbortSignal;
}
/** The slice of `AgentEvent` the reporter reads. `AgentEvent` is assignable to it. */
export interface MissionReportTurnEvent {
  type: string;
  text?: string;
  error?: string;
  code?: string;
  toolName?: string;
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

/**
 * Runs `fn` while the missions write lock is held. `held: false` when the lock stayed busy. The
 * runner's tick holds the lock itself; the reporter takes it again only for its own store writes
 * (`MissionRunner.flushReports`), so no LLM turn or network send runs under it.
 */
export type ReportLock = <T>(fn: () => T) => Promise<{ held: true; value: T } | { held: false }>;

const DIRECT_LOCK: ReportLock = async (fn) => ({ held: true, value: fn() });

export interface MissionReporterDeps {
  store: ReporterStore;
  /** Reports write a `report` event through the single event writer. */
  audit: Pick<MissionAudit, 'append'>;
  turn: MissionReportTurnPort;
  /** Read at send time: the gateway binds after the runtime is composed. `undefined` means none yet. */
  notify: () => MissionNotify | undefined;
  now: () => Date;
  /** The zone `cadence.report` is read in when the charter names none. */
  timeZone: () => string;
  newId?: () => string;
  /** A delivery that could not be confirmed, or a turn that failed. Should not throw. */
  onError: (missionId: string, err: unknown) => void;
  /** True when `chatId` is `platform`'s configured owner DM. Absent: no external chat counts as private. */
  ownerDm?: (platform: string, chatId: string) => boolean;
  /** The report time (`HH:MM`) when the charter has no `cadence.report`: the linked initiative's digest time. */
  defaultReportTime?: (missionId: string) => Promise<string | undefined>;
  /** Per-turn timeout; default `REPORT_TURN_TIMEOUT_MS`. */
  turnTimeoutMs?: number;
}

/** The charter fields the reporter reads. */
export interface MissionReportCharter {
  cadence?: { report?: string | undefined; timezone?: string | undefined } | undefined;
  delivery?: { owner_channel: string } | undefined;
}

/** One unit of report work `plan` decided on, to be run by `run` outside the missions write lock. */
export type ReportJob = {
  mission: Mission;
  /** The `composed` row. A `turn` job's row has no body yet. */
  row: MissionReport;
  channelRaw: string;
  channel: MissionOwnerChannel;
} & ({ kind: 'turn'; text: string } | { kind: 'deliver' });

export interface ReportRunContext {
  /** Runtime disposal: aborts the turn without counting a failed attempt. */
  signal?: AbortSignal;
  /** Default: no lock (the caller already holds it, or is a test). */
  lock?: ReportLock;
}

const HH_MM = /^(\d{1,2}):(\d{2})$/;

/** True for a zone `Intl` knows. The charter schema (`charter.ts`) refuses any other `cadence.timezone`. */
export function isIanaZone(zone: string): boolean {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: zone });
    return true;
  } catch {
    return false;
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

type TurnOutcome = { ok: true; body: string } | { ok: false; failure: string; disposed: boolean };

/**
 * Tell: composes a mission's report and delivers it. The single owner of `reports` rows
 * (`reporter.test.ts`, "single owner: reports"). Work happens in three phases so no LLM turn or send
 * holds the missions write lock (`MissionRunner.flushReports`; `reporter-lock.test.ts`):
 * 1. `plan`, under the lock (the tick's): decides what is due, collects facts, inserts or reuses the
 *    row, renders the turn text. No LLM call, no send.
 * 2. `run`, lock released: the turn (aborted by `ctx.signal` or the per-turn timeout), then the send.
 * 3. `run` takes the lock again (`ReportLock`) for each store write: it re-checks the mission, settles
 *    the row (`settleReport` is a compare-and-set on `state = 'composed'`) and appends the audit event.
 *
 * - Voice: one AgentLoop turn on the owning personality with no tools; its prompt is the system
 *   prompt, the facts (`renderMissionFacts`) the first user message (`mission-report-prompt.test.ts`,
 *   `packages/wiring/src/__tests__/mission-report-turn.test.ts`). The reporter drains the turn. Any
 *   `tool_start` fails the turn (`reporter-retry.test.ts`, "a tool_start fails the turn").
 * - Silence: the report row is the day marker and is written BEFORE the empty check; an empty day
 *   stores `skipped_empty` and returns before any LLM call or send (`mission-report-silent.test.ts`).
 *   `cadence.report: on_change` stores a `fyi` row only when there is something to say, so it never
 *   counts as the day's HH:MM report (`mission-report-on-change.test.ts`).
 * - Retries (`reporter-retry.test.ts`): a `composed` row with no body re-renders from its stored
 *   `facts_json` (so `facts_sha256` and the period stay true) in a fresh session
 *   `mission:<id>:report:<row>:a<n>`. A failed or timed-out turn, and a send that wrote nothing
 *   durable, each count one attempt; at `MAX_REPORT_ATTEMPTS` the row settles `failed` (final). A
 *   body composed resets the count, so the send has its own budget. A `failed` row is skipped when
 *   the next period starts, so its facts roll into the next report.
 * - Delivery: `local` stores the report as sent with `delivery_ref = 'local'` and calls no adapter;
 *   an external channel goes through `notify`. `'owed'` keeps the report `owed` (the delivery ledger
 *   owns the retry); `'held'` is `sent` with no `sent_at`. The body is redacted before it is stored or sent.
 * - Every non-draft mission delivers a pending row. A mission that moves to paused, stopped or ended
 *   gets one more report on the next tick, outside its cadence (`reporter-paused.test.ts`).
 * - Audience: `private` for `local` and the owner's own DM, `shared` otherwise (`reporter-audience.test.ts`).
 * Limitations: delivery is at-least-once: a crash between `notify` and the settle, or a settle that
 * could not take the lock, re-sends the stored body next tick. Report turns are metered in
 * `messages` like any turn but their spend is not charged to `grant.spend`. A mission with neither
 * `cadence.report` nor a linked initiative digest time has no scheduled report.
 */
export class MissionReporter {
  readonly #deps: MissionReporterDeps;
  readonly #newId: () => string;
  /** Report ids a `run` is working on in this process: `plan` never hands one out twice. */
  readonly #inflight = new Set<string>();

  constructor(deps: MissionReporterDeps) {
    this.#deps = deps;
    this.#newId = deps.newId ?? randomUUID;
  }

  /** `plan` then `run` with no lock: for a caller that holds the lock throughout, and for tests. */
  async maybeReport(
    mission: Mission,
    charter: MissionReportCharter,
  ): Promise<MissionReport | null> {
    const job = await this.plan(mission, charter);
    return job === null ? null : this.run(job);
  }

  /**
   * Phase 1. Returns the work to do, or `null` when nothing is due. Call it under the missions write
   * lock: it writes the report row. Throws only on an unexpected failure.
   */
  async plan(mission: Mission, charter: MissionReportCharter): Promise<ReportJob | null> {
    if (mission.state === 'draft') return null;
    const { store } = this.#deps;
    const channelRaw = charter.delivery?.owner_channel ?? 'local';
    const channel = parseMissionOwnerChannel(channelRaw);
    if (channel === null) {
      this.#deps.onError(mission.id, new Error(`owner_channel "${channelRaw}" is not usable`));
      return null;
    }
    // Nothing to send with: leave no marker, so a later tick (once the gateway is up) can report.
    if (channel.kind === 'external' && this.#deps.notify() === undefined) return null;
    const reports = store
      .listReports(mission.id)
      .filter((r) => r.kind === 'daily' || r.kind === 'fyi');
    const pending = reports.filter((r) => r.state === 'composed').at(-1);
    if (pending !== undefined) {
      if (this.#inflight.has(pending.id)) return null;
      return this.#resume(mission, pending, channelRaw, channel);
    }
    const now = this.#deps.now();
    const final = mission.state !== 'active';
    if (final) {
      // One more report for the move into paused, stopped or ended, outside the cadence.
      const last = reports.filter((r) => r.periodEnd !== null).at(-1)?.periodEnd ?? null;
      const since = last ?? mission.createdAt;
      const moved = store
        .listEvents(mission.id, { sinceAt: since })
        .some((e) => e.kind === 'state_changed' && e.at > since);
      if (!moved) return null;
      return this.#open(mission, reports, channelRaw, channel, { kind: 'daily', markEmpty: true });
    }
    const cadence = charter.cadence?.report ?? (await this.#deps.defaultReportTime?.(mission.id));
    if (cadence === undefined) return null;
    if (cadence !== 'on_change') {
      const due = dueMinutes(cadence);
      const zone = charter.cadence?.timezone ?? this.#deps.timeZone();
      if (due === null || minuteOfDay(now, zone) < due) return null;
      const day = localDay(now, zone);
      const done = reports.some(
        (r) =>
          r.kind === 'daily' &&
          r.periodEnd !== null &&
          localDay(new Date(r.periodEnd), zone) === day,
      );
      if (done) return null;
    }
    return this.#open(mission, reports, channelRaw, channel, {
      kind: cadence === 'on_change' ? 'fyi' : 'daily',
      markEmpty: cadence !== 'on_change',
    });
  }

  /** A `composed` row already exists: deliver its body, or run the turn again from its stored facts. */
  #resume(
    mission: Mission,
    row: MissionReport,
    channelRaw: string,
    channel: MissionOwnerChannel,
  ): ReportJob | null {
    const base = { mission, row, channelRaw, channel };
    if (row.bodyMd) return { ...base, kind: 'deliver' };
    const facts = parseMissionFacts(row.factsJson);
    if (facts === null || row.attempts >= MAX_REPORT_ATTEMPTS) {
      this.#fail(row, facts === null ? 'its stored facts are unreadable' : 'too many attempts');
      return null;
    }
    return { ...base, kind: 'turn', text: renderMissionFacts(facts) };
  }

  /** Writes the day marker row for the period since the last report, and returns its turn job. */
  #open(
    mission: Mission,
    reports: readonly MissionReport[],
    channelRaw: string,
    channel: MissionOwnerChannel,
    opts: { kind: MissionReportKind; markEmpty: boolean },
  ): ReportJob | null {
    const { store } = this.#deps;
    // A failed row's period is not reported on: the next report covers it too.
    const last = reports.filter((r) => r.state !== 'failed' && r.periodEnd !== null).at(-1);
    // The first window opens a millisecond before the mission row, so its first events count.
    const since = last?.periodEnd ?? new Date(Date.parse(mission.createdAt) - 1).toISOString();
    const until = this.#deps.now().toISOString();
    const facts = collectMissionFacts(store, mission.id, since, until);
    if (facts === null) throw new Error(`mission_not_found: ${mission.id}`);
    const empty = missionReportIsEmpty(facts);
    if (empty && !opts.markEmpty) return null;
    const factsJson = JSON.stringify(facts);
    // The marker: written BEFORE the empty check returns and before any LLM call or send.
    const row = store.insertReport({
      id: this.#newId(),
      missionId: mission.id,
      kind: opts.kind,
      periodStart: since,
      periodEnd: until,
      factsJson,
      factsSha256: createHash('sha256').update(factsJson).digest('hex'),
      state: empty ? 'skipped_empty' : 'composed',
    });
    if (empty) return null;
    return { mission, row, channelRaw, channel, kind: 'turn', text: renderMissionFacts(facts) };
  }

  /**
   * Phases 2 and 3 for one job. Returns the row as it ended, or `null` when nothing durable
   * happened (disposed, lock busy, mission gone).
   */
  async run(job: ReportJob, ctx: ReportRunContext = {}): Promise<MissionReport | null> {
    if (this.#inflight.has(job.row.id)) return null;
    this.#inflight.add(job.row.id);
    try {
      const lock = ctx.lock ?? DIRECT_LOCK;
      let row = job.row;
      if (job.kind === 'turn') {
        const outcome = await this.#runTurn(job, row.attempts + 1, ctx.signal);
        if (!outcome.ok && outcome.disposed) return null;
        const settled = await lock(() => this.#afterTurn(job, outcome));
        if (!settled.held) {
          this.#deps.onError(
            job.mission.id,
            new Error(`report ${row.id}: the missions lock is busy`),
          );
          return null;
        }
        if (settled.value === null) return null;
        row = settled.value;
        if (row.state !== 'composed' || !row.bodyMd) return row;
      }
      return await this.#deliver(row, job.channel, lock);
    } finally {
      this.#inflight.delete(job.row.id);
    }
  }

  /** Phase 3 after a turn, under the lock: the mission must still exist; settle on the CAS. */
  #afterTurn(job: ReportJob, outcome: TurnOutcome): MissionReport | null {
    const { store } = this.#deps;
    if (store.getMission(job.mission.id) === null) return null;
    const current = store.listReports(job.mission.id).find((r) => r.id === job.row.id);
    if (current === undefined || current.state !== 'composed' || current.bodyMd)
      return current ?? null;
    if (outcome.ok) {
      return (
        store.settleReport(current.id, { state: 'composed', bodyMd: outcome.body, attempts: 0 }) ??
        current
      );
    }
    this.#deps.onError(job.mission.id, new Error(`report turn failed: ${outcome.failure}`));
    return this.#failAttempt(current);
  }

  /** Counts one failed attempt: `composed` again, or `failed` (final) at the cap. */
  #failAttempt(row: MissionReport): MissionReport {
    const attempts = row.attempts + 1;
    if (attempts >= MAX_REPORT_ATTEMPTS) return this.#settle(row, { state: 'failed', attempts });
    return this.#deps.store.settleReport(row.id, { state: 'composed', attempts }) ?? row;
  }

  #fail(row: MissionReport, why: string): void {
    this.#deps.onError(row.missionId, new Error(`report ${row.id} failed: ${why}`));
    this.#settle(row, { state: 'failed', attempts: row.attempts });
  }

  /**
   * Phase 2: drains one report turn. A turn that fails, shows a `tool_start`, returns no text or runs
   * past the timeout is a failed attempt; a disposal abort is not.
   */
  async #runTurn(
    job: ReportJob,
    attempt: number,
    disposeSignal?: AbortSignal,
  ): Promise<TurnOutcome> {
    const timeout = AbortSignal.timeout(this.#deps.turnTimeoutMs ?? REPORT_TURN_TIMEOUT_MS);
    const signal = disposeSignal ? AbortSignal.any([timeout, disposeSignal]) : timeout;
    const audience =
      job.channel.kind === 'local' ||
      this.#deps.ownerDm?.(job.channel.platform, job.channel.chatId) === true
        ? 'private'
        : 'shared';
    let streamed = '';
    let done: string | undefined;
    let failure: string | undefined;
    const aborted = new Promise<'aborted'>((resolve) => {
      if (signal.aborted) resolve('aborted');
      else signal.addEventListener('abort', () => resolve('aborted'), { once: true });
    });
    try {
      const events = this.#deps.turn.runTurn({
        personalityId: job.mission.personalityId,
        sessionKey: `mission:${job.mission.id}:report:${job.row.id}:a${attempt}`,
        text: job.kind === 'turn' ? job.text : '',
        roomAudience: audience,
        abortSignal: signal,
      });
      const it = events[Symbol.asyncIterator]();
      // Drain to exhaustion: `done` is the answer, not the end of the turn. Stop waiting only on abort.
      for (;;) {
        const next = await Promise.race([it.next(), aborted]);
        if (next === 'aborted') {
          void it.return?.()?.catch(() => undefined);
          failure ??= disposeSignal?.aborted ? 'disposed' : 'turn_timeout';
          break;
        }
        if (next.done) break;
        const event = next.value;
        if (event.type === 'text_delta' && typeof event.text === 'string') streamed += event.text;
        else if (event.type === 'done' && typeof event.text === 'string') done = event.text;
        else if (event.type === 'tool_start')
          failure ??= `tool_start ${event.toolName ?? ''}`.trim();
        else if (event.type === 'error') failure ??= event.error ?? event.code ?? 'turn_error';
      }
    } catch (err) {
      failure ??= err instanceof Error ? err.message : String(err);
    }
    if (disposeSignal?.aborted) return { ok: false, failure: 'disposed', disposed: true };
    const body = (done ?? streamed).trim();
    if (failure !== undefined || body === '') {
      return { ok: false, failure: failure ?? 'the personality returned no text', disposed: false };
    }
    return { ok: true, body: redactString(body) };
  }

  /**
   * Hands a composed report to its channel. Returns the settled row, or the row after a failed
   * attempt (still `composed` until the cap, then `failed`).
   */
  async deliver(report: MissionReport, ownerChannel: string): Promise<MissionReport> {
    const channel = parseMissionOwnerChannel(ownerChannel);
    if (channel === null) {
      this.#deps.onError(
        report.missionId,
        new Error(`owner_channel "${ownerChannel}" is not usable`),
      );
      return report;
    }
    return this.#deliver(report, channel, DIRECT_LOCK);
  }

  async #deliver(
    report: MissionReport,
    channel: MissionOwnerChannel,
    lock: ReportLock,
  ): Promise<MissionReport> {
    if (report.state !== 'composed' || !report.bodyMd) return report;
    const settle = async (to: SettleTo): Promise<MissionReport> => {
      const done = await lock(() => this.#settle(report, to));
      if (done.held) return done.value;
      this.#deps.onError(
        report.missionId,
        new Error(`report ${report.id}: the missions lock is busy; it may be sent again`),
      );
      return report;
    };
    if (channel.kind === 'local') return settle({ state: 'sent', deliveryRef: 'local' });
    const notify = this.#deps.notify();
    if (notify === undefined) return report;
    const ref = `${channel.platform}:${channel.chatId}`;
    let result: boolean | 'held' | 'owed' | undefined;
    let thrown: unknown;
    try {
      result = await notify({ platform: channel.platform, chatId: channel.chatId }, report.bodyMd);
    } catch (err) {
      thrown = err;
    }
    if (result === 'owed') {
      // The ledger row is durable and its sweep re-sends: keep the report, never retry here.
      this.#deps.onError(
        report.missionId,
        new Error(`report ${report.id} was not confirmed; the delivery ledger owns the retry`),
      );
      return settle({ state: 'owed', deliveryRef: ref });
    }
    if (thrown !== undefined || result === false || result === undefined) {
      this.#deps.onError(
        report.missionId,
        thrown ?? new Error(`report ${report.id} was not delivered`),
      );
      const attempts = report.attempts + 1;
      return settle(
        attempts >= MAX_REPORT_ATTEMPTS
          ? { state: 'failed', attempts }
          : { state: 'composed', attempts },
      );
    }
    // `held` is handed off to the ledger's quiet hours: sent, but not yet at the owner (no `sent_at`).
    return settle({ state: 'sent', deliveryRef: ref, held: result === 'held' });
  }

  /** One CAS write plus, for a final state, its `report` event. */
  #settle(report: MissionReport, to: SettleTo): MissionReport {
    const settled =
      this.#deps.store.settleReport(report.id, {
        state: to.state,
        ...(to.deliveryRef !== undefined ? { deliveryRef: to.deliveryRef } : {}),
        ...(to.attempts !== undefined ? { attempts: to.attempts } : {}),
        ...(to.state === 'sent' && to.held !== true
          ? { sentAt: this.#deps.now().toISOString() }
          : {}),
      }) ?? report;
    // A `composed` retry is not an outcome: only final states leave an event.
    if (to.state !== 'composed') {
      this.#deps.audit.append({
        missionId: report.missionId,
        kind: 'report',
        actor: 'system',
        payload: {
          report_id: report.id,
          report_kind: report.kind,
          state: to.state,
          facts_sha256: report.factsSha256,
          ...(to.deliveryRef !== undefined ? { delivery_ref: to.deliveryRef } : {}),
          ...(to.state === 'failed' ? { attempts: to.attempts ?? report.attempts } : {}),
        },
      });
    }
    return settled;
  }
}

interface SettleTo {
  state: 'sent' | 'owed' | 'failed' | 'composed';
  deliveryRef?: string;
  held?: boolean;
  attempts?: number;
}
