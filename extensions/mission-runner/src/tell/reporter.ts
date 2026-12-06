import { randomUUID } from 'node:crypto';
import { redactString } from '@ethosagent/safety-redact';
import type {
  Mission,
  MissionReport,
  MissionReportKind,
  MissionStoreNoUpdate,
} from '@ethosagent/types';
import { sha256 } from '../sha256';
import type { MissionAudit } from './audit';
import {
  collectMissionFacts,
  missionReportIsEmpty,
  parseMissionFacts,
  renderMissionFacts,
} from './facts';
import { nameMission } from './status';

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
  /** Aborts on the send timeout (`NOTIFY_TIMEOUT_MS`) or runtime disposal. The reporter stops waiting when it fires, whether or not the binding honours it. */
  signal?: AbortSignal,
) => Promise<boolean | 'held' | 'owed'>;

/** A turn or a send that failed this many times settles the report `failed` (final). */
export const MAX_REPORT_ATTEMPTS = 3;
/** How long one report turn may run before it counts as a failed attempt. */
export const REPORT_TURN_TIMEOUT_MS = 120_000;
/** How long one send may take before the reporter stops waiting and counts a failed attempt. */
export const NOTIFY_TIMEOUT_MS = 30_000;
/** Slack added to a claim's lease beyond the turn and send timeouts. */
export const REPORT_CLAIM_MARGIN_MS = 5 * 60_000;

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
  | 'claimReport'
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
  /** Per-send timeout; default `NOTIFY_TIMEOUT_MS`. */
  notifyTimeoutMs?: number;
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
  /** The claim `plan` took on `row`: every later write on the row presents it, so a stale job cannot act. */
  claimToken: string;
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
export function localDay(now: Date, timeZone: string): string {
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

/** What `MissionReporter` writes on a row it settles. */
interface SettleTo {
  state: 'sent' | 'owed' | 'failed' | 'composed';
  deliveryRef?: string;
  held?: boolean;
  attempts?: number;
  bodyMd?: string;
  /** The channel and audience a freshly composed body is bound to. */
  ownerChannel?: string;
  audience?: 'private' | 'shared';
  /** Keep the claim, with this lease end (a turn that stored its body goes on to the send). */
  renewUntil?: string;
  /** Names why a `failed` row was dropped rather than tried; goes into the event payload. */
  reason?: string;
}

type TurnOutcome = { ok: true; body: string } | { ok: false; failure: string; disposed: boolean };

/**
 * Tell: composes a mission's report and delivers it. The single owner of `reports` rows
 * (`reporter.test.ts`, "single owner: reports"). Work happens in three phases so no LLM turn or send
 * holds the missions write lock (`MissionRunner.flushReports`; `packages/wiring/src/__tests__/compose-missions.test.ts`, "report turns run outside the write lock"):
 * 1. `plan`, under the lock (the tick's): decides what is due, collects facts, inserts or reuses the
 *    row, renders the turn text. No LLM call, no send.
 * 2. `run`, lock released: the turn (aborted by `ctx.signal` or the per-turn timeout), then the send
 *    (aborted by `ctx.signal` or `NOTIFY_TIMEOUT_MS`; `run` stops waiting on either, so a hung send cannot
 *    outlive disposal: `reporter-claim.test.ts`, "dispose with a hung notify returns").
 * 3. `run` takes the lock again (`ReportLock`) for each store write: it re-checks the mission, settles
 *    the row (`settleReport` is a compare-and-set on `state = 'composed'` and the claim token) and
 *    appends the audit event only when that CAS changed the row (`reporter-claim.test.ts`, "a lost
 *    settle leaves no event").
 * - Claims: `plan` claims each row it hands out (`MissionStore.claimReport`: a lease of turn timeout
 *   + send timeout + `REPORT_CLAIM_MARGIN_MS`, a token, and one counted attempt) and skips a row whose
 *   lease is live, so two hosts on one db plan a row once (`reporter-claim.test.ts`, "two hosts"). Before a
 *   send, `run` takes the lock, re-reads the row and renews the lease only if the row is still
 *   `composed`, has a body and carries the job's token; a stale job drops there and never sends
 *   ("a stale job for a sent row never sends"). A settle that cannot get the lock leaves the lease
 *   to expire, so the row is not re-sent before then, and each claim spends one of
 *   `MAX_REPORT_ATTEMPTS` ("lock contention is bounded by the attempt cap").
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
 *   durable, each count one attempt (counted when claimed); at `MAX_REPORT_ATTEMPTS` the row settles
 *   `failed` (final). A body composed resets the count to the send's own first attempt. A `failed` row is skipped when
 *   the next period starts, so its facts roll into the next report.
 * - Delivery: `local` stores the report as sent with `delivery_ref = 'local'` and calls no adapter. A local
 *   report is displayed only through `listLocalReports` (`tell/local-inbox.ts`) behind the web RPC
 *   `missions.reports` (chat's report rows); it never enters a session or a prompt
 *   (`packages/wiring/src/__tests__/mission-report-no-session-write.test.ts`);
 *   an external channel goes through `notify`. `'owed'` keeps the report `owed` (the delivery ledger
 *   owns the retry); `'held'` is `sent` with no `sent_at`. The body is redacted before it is stored or sent.
 * - Every non-draft mission delivers a pending row. A mission that moves to paused, stopped or ended
 *   gets one more report on the next tick, outside its cadence (`reporter-paused.test.ts`). That
 *   final report is an `fyi`, so it never counts as the day's `HH:MM` report
 *   (`reporter-claim.test.ts`, "a final report does not satisfy the day's report"). A turn that
 *   finishes after its mission was stopped or ended is dropped (`failed`, reason
 *   `superseded_by_final_report`) so the final report, whose facts roll that period in, is the one
 *   the owner reads ("a turn finished after a stop is dropped").
 * - Audience: `private` for `local` and the owner's own DM, `shared` otherwise (`reporter-audience.test.ts`).
 * - Channel binding: the row stores the `owner_channel` and audience its body was composed for. `plan`
 *   resumes a stored body only for that same channel and never from `private` to `shared`; otherwise
 *   it drops the body and composes again from the stored facts (the claim counts an attempt as
 *   usual), so a private DM body is never sent to a group after a channel change
 *   (`reporter-channel-binding.test.ts`). Limitation: the check runs at `plan`; a channel change in
 *   the instant between `plan` and the send is not caught.
 * Limitations: delivery is at-least-once: a crash between `notify` and the settle, or a settle that
 * could not take the lock, re-sends the stored body once the lease has expired (bounded by the attempt
 * cap). A disposed turn gives its claim back; a disposed send, and jobs `flushReports` never started, leave
 * theirs to expire, and a claim already counted one attempt. The
 * settle and its event are two writes, not one transaction: the reporter's store view has no `atomic`
 * (`private-deps.test.ts`), the write lock serializes hosts, and a crash between them leaves a settled
 * row with no `report` event. Report turns are metered in
 * `messages` like any turn, attributable by session key `mission:<id>`, but their spend is not
 * charged to `grant.spend`, and there is deliberately no `mission_report` usage kind: a ledger row
 * beside the `messages` row would count the spend twice (`usage-no-double-count.test.ts`, which
 * covers the same single-meter rule for other model calls). A mission with neither
 * `cadence.report` nor a linked initiative digest time has no scheduled report.
 */
export class MissionReporter {
  readonly #deps: MissionReporterDeps;
  readonly #newId: () => string;
  /** Report ids a `run` is working on in this process: `run` never starts one twice at once. */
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

  /** `private` for `local` and the owner's own DM, `shared` for any other chat. */
  #audienceOf(channel: MissionOwnerChannel): 'private' | 'shared' {
    return channel.kind === 'local' ||
      this.#deps.ownerDm?.(channel.platform, channel.chatId) === true
      ? 'private'
      : 'shared';
  }

  /** Lease length: the turn, the send and a margin. */
  #leaseMs(): number {
    return (
      (this.#deps.turnTimeoutMs ?? REPORT_TURN_TIMEOUT_MS) +
      (this.#deps.notifyTimeoutMs ?? NOTIFY_TIMEOUT_MS) +
      REPORT_CLAIM_MARGIN_MS
    );
  }

  /** Takes (or, with `countAttempt: false`, renews) the claim on `row`; `null` when someone else holds it. */
  #claim(row: MissionReport, token: string, countAttempt: boolean): MissionReport | null {
    const now = this.#deps.now();
    return this.#deps.store.claimReport(row.id, {
      token,
      now: now.toISOString(),
      until: new Date(now.getTime() + this.#leaseMs()).toISOString(),
      countAttempt,
    });
  }

  /**
   * True when the store says `plan` has a report to make for a paused, stopped or ended mission: a
   * `composed` row to finish, or a state change after the last report's period. Cheap and read-only,
   * so the runner can skip the charter load for a mission that owes nothing
   * (`reporter-claim.test.ts`, "a stopped mission with nothing new is not loaded").
   */
  owesFinalReport(mission: Mission): boolean {
    if (mission.state === 'draft' || mission.state === 'active') return false;
    const reports = this.#deps.store
      .listReports(mission.id)
      .filter((r) => r.kind === 'daily' || r.kind === 'fyi');
    if (reports.some((r) => r.state === 'composed')) return true;
    return this.#moved(mission, reports);
  }

  /** A `state_changed` event after the last report's period (or the mission's creation). */
  #moved(mission: Mission, reports: readonly MissionReport[]): boolean {
    const last = reports.filter((r) => r.periodEnd !== null).at(-1)?.periodEnd ?? null;
    const since = last ?? mission.createdAt;
    return this.#deps.store
      .listEvents(mission.id, { sinceAt: since })
      .some((e) => e.kind === 'state_changed' && e.at > since);
  }

  /**
   * Phase 1. Returns the work to do, or `null` when nothing is due. Call it under the missions write
   * lock: it writes and claims the report row. Throws only on an unexpected failure.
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
    if (pending !== undefined) return this.#resume(mission, pending, channelRaw, channel);
    const now = this.#deps.now();
    const final = mission.state !== 'active';
    if (final) {
      // One more report for the move into paused, stopped or ended, outside the cadence. An `fyi`,
      // so it is not the day's scheduled report.
      if (!this.#moved(mission, reports)) return null;
      return this.#open(mission, reports, channelRaw, channel, { kind: 'fyi', markEmpty: true });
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

  /** A `composed` row already exists: claim it, then deliver its body or run the turn again from its stored facts. */
  #resume(
    mission: Mission,
    row: MissionReport,
    channelRaw: string,
    channel: MissionOwnerChannel,
  ): ReportJob | null {
    // A live lease is somebody's work in flight (this process or another host): leave it alone.
    if (row.claimedUntil !== null && row.claimedUntil > this.#deps.now().toISOString()) return null;
    // A body is delivered only to the channel and audience it was composed for. If the owner
    // moved the report (a DM to a group, another chat) since, the body is dropped and composed
    // again from the stored facts for the current target: a private body is never re-sent to a
    // wider audience (`reporter-channel-binding.test.ts`).
    const audience = this.#audienceOf(channel);
    const rebind =
      !!row.bodyMd &&
      (row.ownerChannel !== channelRaw || (row.audience === 'private' && audience === 'shared'));
    const facts = row.bodyMd && !rebind ? null : parseMissionFacts(row.factsJson);
    if ((!row.bodyMd || rebind) && facts === null) {
      this.#fail(row, 'its stored facts are unreadable');
      return null;
    }
    if (row.attempts >= MAX_REPORT_ATTEMPTS) {
      this.#fail(row, 'too many attempts');
      return null;
    }
    const claimToken = randomUUID();
    const claimed = this.#claim(row, claimToken, true);
    if (claimed === null) return null;
    let held = claimed;
    if (rebind) {
      // An empty body is "no body" everywhere the reporter reads one; the claim and its attempt stay.
      const cleared = this.#deps.store.settleReport(row.id, {
        state: 'composed',
        bodyMd: '',
        attempts: claimed.attempts,
        claimToken,
        renewUntil: new Date(this.#deps.now().getTime() + this.#leaseMs()).toISOString(),
      });
      if (cleared === null) return null;
      held = cleared;
    }
    const base = { mission, row: held, channelRaw, channel, claimToken };
    return facts === null
      ? { ...base, kind: 'deliver' }
      : { ...base, kind: 'turn', text: renderMissionFacts(facts) };
  }

  /** Writes the day marker row for the period since the last report, and returns its claimed turn job. */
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
      factsSha256: sha256(factsJson),
      state: empty ? 'skipped_empty' : 'composed',
      ownerChannel: channelRaw,
      audience: this.#audienceOf(channel),
    });
    if (empty) return null;
    const claimToken = randomUUID();
    const claimed = this.#claim(row, claimToken, true);
    if (claimed === null) return null;
    return {
      mission,
      row: claimed,
      channelRaw,
      channel,
      claimToken,
      kind: 'turn',
      text: renderMissionFacts(facts),
    };
  }

  /**
   * Phases 2 and 3 for one job. Returns the row as it ended, or `null` when nothing durable
   * happened (disposed, lock busy, mission gone, or the job was stale: its claim is no longer the row's).
   */
  async run(job: ReportJob, ctx: ReportRunContext = {}): Promise<MissionReport | null> {
    if (this.#inflight.has(job.row.id)) return null;
    this.#inflight.add(job.row.id);
    try {
      const lock = ctx.lock ?? DIRECT_LOCK;
      let row = job.row;
      if (job.kind === 'turn') {
        const outcome = await this.#runTurn(job, row.attempts, ctx.signal);
        if (!outcome.ok && outcome.disposed) {
          // Not a failed attempt: give back the claim and its counted attempt (best effort; a busy
          // lock leaves the lease to expire). Pinned by `reporter-retry.test.ts`, "a disposal abort".
          await lock(() =>
            this.#deps.store.settleReport(row.id, {
              state: 'composed',
              attempts: Math.max(0, row.attempts - 1),
              claimToken: job.claimToken,
            }),
          );
          return null;
        }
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
      return await this.#deliver(row, job.channel, lock, job.claimToken, ctx.signal);
    } finally {
      this.#inflight.delete(job.row.id);
    }
  }

  /** Phase 3 after a turn, under the lock: the mission must exist and the claim must still be the job's. */
  #afterTurn(job: ReportJob, outcome: TurnOutcome): MissionReport | null {
    const { store } = this.#deps;
    const mission = store.getMission(job.mission.id);
    if (mission === null) return null;
    const current = store.listReports(job.mission.id).find((r) => r.id === job.row.id);
    if (
      current === undefined ||
      current.state !== 'composed' ||
      current.bodyMd ||
      current.claimToken !== job.claimToken
    )
      return null;
    if (outcome.ok) {
      // Stopped or ended while the turn ran: the final report (its facts cover this period, since a
      // `failed` row is skipped when the next period starts) is the one the owner reads, so this body
      // is dropped, not sent ahead of it. Pinned by `reporter-claim.test.ts`, "a turn finished after a stop".
      if (
        mission.state !== job.mission.state &&
        (mission.state === 'stopped' || mission.state === 'ended')
      ) {
        return this.#settle(
          current,
          { state: 'failed', attempts: current.attempts, reason: 'superseded_by_final_report' },
          job.claimToken,
        );
      }
      // The send is this claim's first send attempt: the turn's attempts do not carry over.
      return this.#settle(
        current,
        {
          state: 'composed',
          bodyMd: outcome.body,
          ownerChannel: job.channelRaw,
          audience: this.#audienceOf(job.channel),
          attempts: 1,
          renewUntil: new Date(this.#deps.now().getTime() + this.#leaseMs()).toISOString(),
        },
        job.claimToken,
      );
    }
    this.#deps.onError(job.mission.id, new Error(`report turn failed: ${outcome.failure}`));
    return this.#failAttempt(current, job.claimToken);
  }

  /** The claim already counted this attempt: `composed` again (claim cleared), or `failed` (final) at the cap. */
  #failAttempt(row: MissionReport, token: string): MissionReport | null {
    return this.#settle(
      row,
      {
        state: row.attempts >= MAX_REPORT_ATTEMPTS ? 'failed' : 'composed',
        attempts: row.attempts,
      },
      token,
    );
  }

  #fail(row: MissionReport, why: string): void {
    this.#deps.onError(row.missionId, new Error(`report ${row.id} failed: ${why}`));
    this.#settle(row, { state: 'failed', attempts: row.attempts }, null);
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
    const audience = this.#audienceOf(job.channel);
    let streamed = '';
    let done: string | undefined;
    let failure: string | undefined;
    const aborted = abortedPromise(signal);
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
          // The stated exception to CLAUDE.md "Drain AgentLoop.run() to exhaustion": a turn that
          // is past its timeout or whose runtime is disposed cannot be drained (it may never
          // yield again), so the iterator is closed instead. Pinned by `reporter-retry.test.ts`,
          // "a timed-out turn counts as a failed attempt", and `reporter-claim.test.ts`, "dispose with a hung notify returns".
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
    return { ok: true, body: redactString(nameMission(job.mission.title, body)) };
  }

  /**
   * Hands a composed report to its channel: claims it, then sends. Returns the settled row, or the
   * row after a failed attempt (still `composed` until the cap, then `failed`).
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
    const token = randomUUID();
    const claimed = this.#claim(report, token, true);
    if (claimed === null) return report;
    return (await this.#deliver(claimed, channel, DIRECT_LOCK, token)) ?? report;
  }

  /**
   * Phase 2 and 3 of a send. `null` when nothing was settled: the job was stale (the row is no
   * longer ours, `composed` and bodied), the lock stayed busy (nothing was sent: the lease expires and the row is
   * claimed again, counted), the send was cut short by disposal, or a settle was lost (the lease holds the row).
   */
  async #deliver(
    claimed: MissionReport,
    channel: MissionOwnerChannel,
    lock: ReportLock,
    token: string,
    disposeSignal?: AbortSignal,
  ): Promise<MissionReport | null> {
    const { store } = this.#deps;
    const settle = async (to: SettleTo): Promise<MissionReport | null> => {
      const done = await lock(() => this.#settle(claimed, to, token));
      if (done.held) return done.value;
      this.#deps.onError(
        claimed.missionId,
        new Error(`report ${claimed.id}: the missions lock is busy; it may be sent again`),
      );
      return null;
    };
    if (channel.kind === 'local') {
      if (!claimed.bodyMd) return null;
      return settle({ state: 'sent', deliveryRef: 'local' });
    }
    const notify = this.#deps.notify();
    if (notify === undefined) return null;
    // Before the send, under the lock: the row must still be ours, composed and bodied; renewing the
    // lease keeps another host off it for the whole send. Anything else is a stale job: drop it.
    const checked = await lock(() => {
      const current = store.listReports(claimed.missionId).find((r) => r.id === claimed.id);
      if (
        current === undefined ||
        current.state !== 'composed' ||
        !current.bodyMd ||
        current.claimToken !== token
      )
        return null;
      return this.#claim(current, token, false);
    });
    if (!checked.held) {
      this.#deps.onError(
        claimed.missionId,
        new Error(`report ${claimed.id}: the missions lock is busy; not sent`),
      );
      return null;
    }
    const report = checked.value;
    if (report === null || !report.bodyMd) return null;
    const ref = `${channel.platform}:${channel.chatId}`;
    let result: boolean | 'held' | 'owed' | undefined;
    let thrown: unknown;
    const timeout = AbortSignal.timeout(this.#deps.notifyTimeoutMs ?? NOTIFY_TIMEOUT_MS);
    const signal = disposeSignal ? AbortSignal.any([timeout, disposeSignal]) : timeout;
    try {
      const sending = notify(
        { platform: channel.platform, chatId: channel.chatId },
        report.bodyMd,
        signal,
      );
      sending.catch(() => undefined); // a send we stopped waiting on must not become an unhandled rejection
      const raced = await Promise.race([sending, abortedPromise(signal)]);
      if (raced === 'aborted') {
        // Disposed: the send may or may not have gone out, and the lease holds the row until it expires.
        if (disposeSignal?.aborted) return null;
        thrown = new Error(`report ${report.id}: the send timed out`);
      } else {
        result = raced;
      }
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
      // The claim already counted this attempt.
      return settle({
        state: report.attempts >= MAX_REPORT_ATTEMPTS ? 'failed' : 'composed',
        attempts: report.attempts,
      });
    }
    // `held` is handed off to the ledger's quiet hours: sent, but not yet at the owner (no `sent_at`).
    return settle({ state: 'sent', deliveryRef: ref, held: result === 'held' });
  }

  /**
   * One CAS write plus, for a final state, its `report` event. `null` when the CAS changed no row
   * (the claim was lost or the row is already final): then no event is written. `token` null skips the claim check
   * (plan-time `#fail` on a row nobody holds).
   */
  #settle(report: MissionReport, to: SettleTo, token: string | null): MissionReport | null {
    const settled = this.#deps.store.settleReport(report.id, {
      state: to.state,
      ...(token !== null ? { claimToken: token } : {}),
      ...(to.bodyMd !== undefined ? { bodyMd: to.bodyMd } : {}),
      ...(to.ownerChannel !== undefined ? { ownerChannel: to.ownerChannel } : {}),
      ...(to.audience !== undefined ? { audience: to.audience } : {}),
      ...(to.renewUntil !== undefined ? { renewUntil: to.renewUntil } : {}),
      ...(to.deliveryRef !== undefined ? { deliveryRef: to.deliveryRef } : {}),
      ...(to.attempts !== undefined ? { attempts: to.attempts } : {}),
      ...(to.state === 'sent' && to.held !== true
        ? { sentAt: this.#deps.now().toISOString() }
        : {}),
    });
    if (settled === null) return null;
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
          ...(to.reason !== undefined ? { reason: to.reason } : {}),
        },
      });
    }
    return settled;
  }
}

/** Resolves `'aborted'` when `signal` fires (at once when it already has). */
function abortedPromise(signal: AbortSignal): Promise<'aborted'> {
  return new Promise<'aborted'>((resolve) => {
    if (signal.aborted) resolve('aborted');
    else signal.addEventListener('abort', () => resolve('aborted'), { once: true });
  });
}
