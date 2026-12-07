import type { Mission, MissionReport } from '@ethosagent/types';

// Types, ports and constants of the mission reporter. `reporter.ts` holds the class, its store view
// and deps (the single-owner scan in `reporter.test.ts` names the files that mention the report
// writers) and re-exports every name here, so importers keep using `./tell/reporter`.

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
  /** The mission this report is about, set by `MissionReporter`; `withDemoEmbed` binds the demo to it. */
  missionId?: string;
  sessionKey: string;
  /** `renderMissionFacts`: the turn's first user message. */
  text: string;
  /**
   * `private` only when the owner channel is `local` or the owner's own DM (`MissionReporterDeps.ownerDm`,
   * bound in packages/wiring/src/compose-loop-missions.ts to `channel_filter.<platform>.ownerUserId`); `shared` otherwise, so a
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

/**
 * Runs `fn` while the missions write lock is held. `held: false` when the lock stayed busy. The
 * runner's tick holds the lock itself; the reporter takes it again only for its own store writes
 * (`MissionRunner.flushReports`), so no LLM turn or network send runs under it.
 */
export type ReportLock = <T>(fn: () => T) => Promise<{ held: true; value: T } | { held: false }>;

export const DIRECT_LOCK: ReportLock = async (fn) => ({ held: true, value: fn() });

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

/** What `MissionReporter` writes on a row it settles. */
export interface SettleTo {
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

export type TurnOutcome =
  | { ok: true; body: string }
  | { ok: false; failure: string; disposed: boolean };
