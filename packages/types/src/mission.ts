/**
 * Mission contracts: the top-level object that owns a charter, a grant, a
 * level and a mode, plus the rows the mission store keeps and the port the
 * mission runner reads through. Zero dependencies (contracts layer). Plan
 * missions, "Data model" and "Charter schema".
 */

/** 0 shadow, 1 builder, 2 maintainer, 3 operator, 4 owner. */
export type MissionLevel = 0 | 1 | 2 | 3 | 4;
export type MissionMode = 'standard' | 'yolo';
export type MissionState = 'draft' | 'active' | 'paused' | 'stopped' | 'ended';
export type MissionVersionState =
  | 'draft'
  | 'scoped'
  | 'locked'
  | 'in_progress'
  | 'achieved'
  | 'parked';
export type MilestoneState = 'pending' | 'running' | 'validating' | 'passed' | 'failed' | 'parked';
export type BacklogSourceKind = 'brief' | 'discovery' | 'premortem' | 'event' | 'owner' | 'plan';
export type BacklogKind = 'code' | 'other';
export type BacklogState =
  | 'proposed'
  | 'adopted'
  | 'rejected'
  | 'parked'
  | 'in_goal'
  | 'done'
  | 'failed';
/**
 * `unresolved` is final: a crashed intent whose outcome no probe could confirm. The effect may or may not
 * have happened, so it is never retried automatically; the owner decides (`MissionActionLedger.reconcile`).
 */
export type MissionActionState =
  | 'intent'
  | 'done'
  | 'failed'
  | 'undone'
  | 'undo_failed'
  | 'unresolved';
export type MissionActionClass =
  | 'pr_open'
  | 'pr_merge'
  | 'deploy'
  | 'rollback'
  | 'repo_create'
  | 'service_create'
  | 'workspace'
  | 'spend'
  | 'payment'
  | 'outbound_message'
  | 'delete_unowned'
  | 'domain_purchase'
  | 'dns_change'
  | 'git_push'
  | 'git_merge'
  | 'undo';
export type MissionEventRefStore =
  | 'missions'
  | 'initiatives'
  | 'goals'
  | 'observability'
  | 'evidence';
export type MissionEventKind =
  | 'suggestion'
  | 'decision'
  | 'backlog_item'
  | 'goal'
  | 'attempt'
  | 'tool_call'
  | 'tool_blocked'
  | 'network_exempt'
  | 'action'
  | 'evidence'
  | 'wakeup'
  | 'premortem'
  | 'version_scoped'
  | 'version_locked'
  | 'version_achieved'
  | 'milestone'
  | 'validator_passed'
  | 'validator_failed'
  | 'breaker'
  | 'blocked'
  | 'grant_changed'
  | 'level_changed'
  | 'mode_changed'
  | 'report'
  | 'question'
  | 'fyi'
  | 'would_build'
  | 'would_ship'
  | 'state_changed'
  /** Why a failed item's goal failed, before any retry (plan D1, `act/diagnose.ts`). */
  | 'item_diagnosed';
/**
 * Why a mission is paused, as a machine-readable code beside the human message
 * (`Mission.pausedReason`). Written only by `MissionStateMachine` (single owner).
 */
export type MissionPauseCode =
  | 'missions_disabled'
  | 'yolo_not_allowed'
  | 'charter_changed_outside_service'
  | 'reassign_pending'
  | 'charter_row_mismatch'
  | 'owner_paused'
  | 'charter_invalid';
/** Why a mission stopped or ended, beside the message (`Mission.stopReason`). */
export type MissionStopCode = 'owner_stopped' | 'stop_condition' | 'system_stopped';
export type MissionWakeupSource = 'cron' | 'event' | 'self';
export type MissionWakeupState = 'pending' | 'fired' | 'skipped' | 'expired' | 'refused';
export type MissionReportKind = 'daily' | 'milestone' | 'retro' | 'fyi' | 'question';
/**
 * `failed` is final: the turn or the send failed `MAX_REPORT_ATTEMPTS` times (`MissionReporter`,
 * extensions/mission-runner/src/tell/reporter.ts; pinned by `reporter-retry.test.ts`).
 */
export type MissionReportState = 'composed' | 'sent' | 'skipped_empty' | 'owed' | 'failed';

/** First character of a mission id; a template literal cannot say "non-empty", so the suffix leads with one of these. */
type MissionIdHead =
  | 'a'
  | 'b'
  | 'c'
  | 'd'
  | 'e'
  | 'f'
  | 'g'
  | 'h'
  | 'i'
  | 'j'
  | 'k'
  | 'l'
  | 'm'
  | 'n'
  | 'o'
  | 'p'
  | 'q'
  | 'r'
  | 's'
  | 't'
  | 'u'
  | 'v'
  | 'w'
  | 'x'
  | 'y'
  | 'z'
  | '0'
  | '1'
  | '2'
  | '3'
  | '4'
  | '5'
  | '6'
  | '7'
  | '8'
  | '9';

/**
 * Who did a thing: `owner:<platform>:<id>`, `web:admin`, `cli`, `mission:auto`,
 * `mission:<id>`, `reviewer` or `system`. `mission:` alone has no suffix and is refused.
 */
export type MissionActor =
  | `owner:${string}:${string}`
  | 'web:admin'
  | 'cli'
  | `mission:${MissionIdHead}${string}`
  | 'reviewer'
  | 'system';

export interface MissionGrant {
  github?: { org: string; repos: string[]; create?: boolean };
  git?: { remote: string; create?: boolean };
  deploy?: Array<{ vercel: { projects: string[] } } | { local: { compose: string; port: number } }>;
  services?: string[];
  spend?: {
    usd_per_day: number;
    usd_total?: number;
    one_off_max_usd?: number;
    /** The cap one goal runs under; absent means $3 clamped to `usd_per_day` (mission-runner `goalCapUsd`). */
    usd_per_goal?: number;
  };
  hardline_allowed?: Array<{ class: MissionActionClass; max_usd: number }>;
  network?: { allow: string[] };
}

export interface MissionCharterVersion {
  id: string;
  done_when: string;
}

export type MissionTrigger =
  | { github: { hook: string; events: string[] } }
  | { git: string[] }
  | { watch: { url: string; every_minutes?: number; after?: 'first_deploy' } };

/** The parsed `charter.yaml`. The zod schema (mission-runner) is `.strict()` over this shape. */
export interface MissionCharter {
  id: string;
  title: string;
  personality: string;
  outcome: string;
  north_star?: { metric: string; target: number };
  level: MissionLevel;
  mode: MissionMode;
  workspace?: {
    provider?: string;
    coding_agent?: string;
    folder?: string;
    /** The docker box's network (G-MSN-WSNET, ADR 0017); absent reads as `open`. */
    network?: 'none' | 'open';
  };
  versions: MissionCharterVersion[];
  initiatives?: string[];
  grant: MissionGrant;
  cadence?: { report?: string; milestone?: string; retro?: string; timezone?: string };
  triggers?: MissionTrigger[];
  self_schedule?: { max_pending: number };
  stop: { ends_on: string; plateau_days?: number };
  breaker?: { failed_deploys_24h?: number; reverts_24h?: number };
  delivery?: { owner_channel: string };
}

export interface Mission {
  id: string;
  personalityId: string;
  title: string;
  charterPath: string;
  charterSha256: string;
  grantVersion: number;
  level: MissionLevel;
  mode: MissionMode;
  state: MissionState;
  traceId: string;
  pausedReason: string | null;
  pausedReasonCode: MissionPauseCode | null;
  stopReason: string | null;
  stopReasonCode: MissionStopCode | null;
  createdAt: string;
  updatedAt: string;
}

export interface MissionVersion {
  missionId: string;
  versionId: string;
  ordinal: number;
  title: string;
  doneWhenMd: string;
  specJson: string | null;
  specSha256: string | null;
  premortemEventId: string | null;
  state: MissionVersionState;
  scopeDecidedBy: string | null;
  lockedAt: string | null;
  achievedAt: string | null;
}

export interface Milestone {
  id: string;
  missionId: string;
  versionId: string;
  ordinal: number;
  scopeJson: string;
  state: MilestoneState;
  attempts: number;
  summaryMd: string | null;
  validatorVerdictJson: string | null;
  demoEvidenceIds: string[];
  createdAt: string;
  closedAt: string | null;
}

export interface BacklogItem {
  id: string;
  missionId: string;
  versionId: string | null;
  milestoneId: string | null;
  sourceKind: BacklogSourceKind;
  sourceRef: string | null;
  title: string;
  bodyMd: string;
  kind: BacklogKind;
  rank: number;
  state: BacklogState;
  decisionEventId: string | null;
  goalId: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface MissionAction {
  id: string;
  missionId: string;
  goalId: string | null;
  attemptN: number | null;
  toolCallId: string | null;
  toolName: string;
  actionClass: MissionActionClass;
  target: string;
  reversible: boolean;
  undoRecipeJson: string | null;
  state: MissionActionState;
  costUsd: number;
  parentActionId: string | null;
  eventId: string;
  /** Unique across the table when set: a second intent with the same key is refused by the database. */
  idempotencyKey: string | null;
  /** Redacted JSON outcome the settle recorded, or null while the row is an `intent`. */
  resultJson: string | null;
  /** How many reconcile passes found the outcome unknown. */
  reconcileAttempts: number;
  /** When the last reconcile pass looked (the backoff is measured from it), or null. */
  lastReconcileAt: string | null;
  /** The budget hold this action spends from, or null. A hold linked to an `intent` or `unresolved` action keeps counting. */
  reservationId: string | null;
  /** The process that recorded the intent (`process.pid` and a per-store-open token); null for rows migrated from v2. */
  holderPid: number | null;
  holderToken: string | null;
  /** Refreshed while the effect runs; an intent whose holder is gone or whose heartbeat is stale is reconcilable. */
  heartbeatAt: string | null;
  createdAt: string;
  finishedAt: string | null;
}

export interface MissionEvent {
  id: string;
  missionId: string;
  traceId: string;
  parentId: string | null;
  kind: MissionEventKind;
  actor: MissionActor;
  refStore: MissionEventRefStore | null;
  refId: string | null;
  payloadJson: string;
  redacted: boolean;
  at: string;
}

export interface MissionWakeup {
  id: string;
  missionId: string;
  source: MissionWakeupSource;
  reason: string;
  fireAt: string;
  eventRef: string | null;
  reservationId: string | null;
  state: MissionWakeupState;
  createdByEventId: string;
  createdAt: string;
  firedAt: string | null;
}

export type MissionReservationState = 'held' | 'spent' | 'released';

export interface MissionReservation {
  id: string;
  missionId: string;
  day: string;
  reservedUsd: number;
  /** `pid:<pid>:<token>` of the store handle that took the hold (derived by the store, never caller-supplied). */
  holder: string;
  holderPid: number | null;
  holderToken: string | null;
  /** `held` counts while unexpired or while a linked `intent`/`unresolved` action exists; `spent` counts `spentUsd`; `released` counts nothing. */
  state: MissionReservationState;
  spentUsd: number | null;
  createdAt: string;
  expiresAt: string;
}

export interface MissionReport {
  id: string;
  missionId: string;
  kind: MissionReportKind;
  periodStart: string | null;
  periodEnd: string | null;
  factsJson: string;
  factsSha256: string;
  bodyMd: string | null;
  deliveryRef: string | null;
  state: MissionReportState;
  /**
   * Turn or send attempts counted since the row last made progress. Counted when a turn or send is
   * CLAIMED (`MissionStore.claimReport`), not when it fails, so a settle that never lands (lock
   * busy, crash) still spends one of `MAX_REPORT_ATTEMPTS`.
   */
  attempts: number;
  /** ISO end of the live claim on this row, or null: `claimReport` skips a row whose lease has not passed. */
  claimedUntil: string | null;
  /** Who holds the claim: a settle or a send must present it (`MissionReportSettle.claimToken`). */
  claimToken: string | null;
  /**
   * The raw `delivery.owner_channel` the body was composed for, and the memory audience its turn
   * ran with. Set when the row is created and again when a body is composed; a body is delivered
   * only to the channel it was composed for (`MissionReporter`, "Channel binding"). Null on rows
   * written before the columns existed, which the reporter recomposes.
   */
  ownerChannel: string | null;
  audience: 'private' | 'shared' | null;
  createdAt: string;
  sentAt: string | null;
}

/** Input shapes: the store mints ids (where it owns them) and timestamps. */
export interface NewMission {
  id: string;
  personalityId: string;
  title: string;
  charterPath: string;
  charterSha256: string;
  grantVersion?: number;
  level: MissionLevel;
  mode: MissionMode;
  /** A mission is born `draft`; every later move goes through `MissionStateMachine`. */
  state?: 'draft';
  traceId: string;
}

export type NewMissionVersion = Pick<
  MissionVersion,
  'missionId' | 'versionId' | 'ordinal' | 'title' | 'doneWhenMd'
>;

/** What `setMilestoneResult` writes: the run count, and the summary and verdict when given. */
export interface MilestoneResult {
  attempts: number;
  summaryMd?: string;
  validatorVerdictJson?: string;
}

export type NewMilestone = Pick<
  Milestone,
  'id' | 'missionId' | 'versionId' | 'ordinal' | 'scopeJson'
>;

export type NewBacklogItem = Pick<
  BacklogItem,
  'id' | 'missionId' | 'sourceKind' | 'title' | 'bodyMd' | 'kind' | 'rank'
> &
  Partial<Pick<BacklogItem, 'versionId' | 'milestoneId' | 'sourceRef'>>;

export type NewMissionAction = Pick<
  MissionAction,
  'id' | 'missionId' | 'toolName' | 'actionClass' | 'target' | 'reversible' | 'eventId'
> &
  Partial<
    Pick<
      MissionAction,
      | 'goalId'
      | 'attemptN'
      | 'toolCallId'
      | 'undoRecipeJson'
      | 'parentActionId'
      | 'costUsd'
      | 'idempotencyKey'
      | 'reservationId'
    >
  >;

export type NewMissionEvent = Pick<
  MissionEvent,
  'id' | 'missionId' | 'traceId' | 'kind' | 'actor' | 'payloadJson' | 'redacted'
> &
  Partial<Pick<MissionEvent, 'parentId' | 'refStore' | 'refId'>>;

export type NewMissionWakeup = Pick<
  MissionWakeup,
  'id' | 'missionId' | 'source' | 'reason' | 'fireAt' | 'createdByEventId'
> &
  Partial<Pick<MissionWakeup, 'eventRef' | 'reservationId'>>;

/** Legacy reservation row input; nothing writes it any more (`reserveBudget` is the only writer). Kept so the published type surface does not shrink. */
export type NewMissionReservation = Pick<
  MissionReservation,
  'id' | 'missionId' | 'day' | 'reservedUsd' | 'holder' | 'expiresAt'
>;

/**
 * The ceilings `reserveBudget` checks. Every value must be finite and >= 0 (the store throws
 * `invalid_caps` otherwise). `globalDayUsd` is the constitution's `missions.maxUsdPerDay`: absent means
 * "no ceiling configured", and a reservation above 0 is then refused `no_global_ceiling` (fail closed).
 */
export interface MissionBudgetCaps {
  /** The mission's `grant.spend.usd_per_day` (absent grant = 0). */
  dayUsd: number;
  /** The mission's `grant.spend.usd_total`, across all days. */
  totalUsd?: number;
  /** The constitution's `missions.maxUsdPerDay`, across ALL missions on this host. */
  globalDayUsd?: number;
  /** The mission's `grant.spend.one_off_max_usd`, per reservation. */
  oneOffMaxUsd?: number;
}

export type MissionBudgetRefusalCode =
  | 'one_off_cap'
  | 'day_cap'
  | 'total_cap'
  | 'global_day_cap'
  | 'no_global_ceiling';

/**
 * `day` is derived by the store from its clock as the UTC date (`YYYY-MM-DD`); a supplied `day` that
 * differs throws `reservation_day_mismatch`. The holder is derived by the store too.
 */
export interface NewBudgetReservation {
  id: string;
  missionId: string;
  reservedUsd: number;
  expiresAt: string;
  day?: string;
  caps: MissionBudgetCaps;
}

export type ReserveBudgetResult =
  | { ok: true; reservation: MissionReservation }
  | { ok: false; code: MissionBudgetRefusalCode; capUsd: number; usedUsd: number };

/** What `spentToday` returns for a UTC day: committed spend and counted holds. */
export interface MissionDaySpend {
  spentUsd: number;
  heldUsd: number;
}

export type NewMissionReport = Pick<
  MissionReport,
  'id' | 'missionId' | 'kind' | 'factsJson' | 'factsSha256' | 'state'
> &
  Partial<
    Pick<
      MissionReport,
      'periodStart' | 'periodEnd' | 'bodyMd' | 'deliveryRef' | 'ownerChannel' | 'audience'
    >
  >;

/** What `MissionStore.settleReport` writes onto a `composed` report row. */
export interface MissionReportSettle {
  state: MissionReportState;
  /** An empty string clears the body: the reporter reads an empty body as "none". */
  bodyMd?: string;
  deliveryRef?: string;
  sentAt?: string;
  /** Rebinds the row to the channel and audience its body was composed for. */
  ownerChannel?: string;
  audience?: 'private' | 'shared';
  /** Replaces the row's attempt count. */
  attempts?: number;
  /** Compare-and-set on the row's `claimToken`: a row claimed by someone else is left unchanged. */
  claimToken?: string;
  /**
   * Keeps the claim and moves its lease end here (a turn that stored its body goes on to the send).
   * Absent, the settle clears the claim.
   */
  renewUntil?: string;
}

/** What `MissionStore.claimReport` takes. */
export interface MissionReportClaim {
  token: string;
  /** ISO now: a lease that ends at or before it is no longer live. */
  now: string;
  /** ISO end of the new lease. */
  until: string;
  /** True for a new claim (adds 1 to `attempts`); false when the holder renews its own lease. */
  countAttempt: boolean;
}

/**
 * The mission store port. Raw row access: the single-owner rules (state moves
 * through `MissionStateMachine`, events through `MissionAudit.append`,
 * actions through `MissionActionLedger`) live in the classes above this port.
 * Every list is ordered with a `rowid` tie-break.
 */
export interface MissionStore {
  insertMission(input: NewMission): Mission;
  getMission(id: string): Mission | null;
  listMissions(filter?: { state?: MissionState; personalityId?: string }): Mission[];
  updateMission(
    id: string,
    patch: Partial<
      Pick<
        Mission,
        | 'personalityId'
        | 'title'
        | 'charterSha256'
        | 'grantVersion'
        | 'level'
        | 'mode'
        | 'state'
        | 'pausedReason'
        | 'pausedReasonCode'
        | 'stopReason'
        | 'stopReasonCode'
      >
    >,
    /**
     * Compare-and-set: when `charterSha256` is given the update applies only if the row's
     * `charter_sha256` still equals it (`UPDATE ... WHERE charter_sha256 IS ?`). A refused guard
     * returns `null`, like a missing row; the caller re-reads to tell the two apart.
     */
    guard?: { charterSha256: string },
  ): Mission | null;

  insertVersion(input: NewMissionVersion): MissionVersion;
  getVersion(missionId: string, versionId: string): MissionVersion | null;
  listVersions(missionId: string): MissionVersion[];
  /**
   * Sets the spec once; a second call on a locked spec throws. The store does not verify
   * `specSha256` matches `specJson` (the caller's job, `MissionVersions.lock`, proposed), and
   * `premortemEventId` / `lockedAt` are not frozen by the trigger.
   */
  lockVersionSpec(
    missionId: string,
    versionId: string,
    spec: { specJson: string; specSha256: string; premortemEventId?: string | null },
  ): MissionVersion | null;
  setVersionState(
    missionId: string,
    versionId: string,
    state: MissionVersionState,
    /** Who decided the scope (`owner`, `silence`, `auto`); written with the state, never cleared. */
    scopeDecidedBy?: string,
  ): MissionVersion | null;

  insertMilestone(input: NewMilestone): Milestone;
  listMilestones(missionId: string, versionId?: string): Milestone[];
  setMilestoneState(id: string, state: MilestoneState): Milestone | null;
  /** Writes the run count, and the summary and validator verdict when given (a field left out is kept). */
  setMilestoneResult(id: string, result: MilestoneResult): Milestone | null;

  insertBacklogItem(input: NewBacklogItem): BacklogItem;
  listBacklog(missionId: string, state?: BacklogState): BacklogItem[];
  /**
   * `decisionEventId`, when given, is stored on the item (the `decision` event that moved it).
   * `goalId`, when given, is stored as `goal_id` (UNIQUE: a second item with the same goal throws);
   * a later write that names none keeps it; `null` clears it (a retried item gets a new goal).
   * Callers go through `MissionStateMachine`.
   */
  setBacklogState(
    id: string,
    state: BacklogState,
    decisionEventId?: string,
    goalId?: string | null,
  ): BacklogItem | null;

  /**
   * Records the intent row (state `intent`). A reused `idempotencyKey` (or id) throws: the table's
   * UNIQUE constraint and the `mission_actions_no_replace` trigger are the enforcers
   * (`mission-store/src/__tests__/action-immutable.test.ts`). Only `MissionActionLedger` calls it.
   */
  recordActionIntent(input: NewMissionAction): MissionAction;
  /** Moves an `intent` row to `done`, `failed` or `unresolved`. Returns null (changing nothing) for an unknown or already settled id. */
  settleAction(
    id: string,
    outcome: {
      state: Extract<MissionActionState, 'done' | 'failed' | 'unresolved'>;
      costUsd?: number;
      resultJson?: string;
    },
  ): MissionAction | null;
  /** Moves a `done` row to `undone` or `undo_failed`; null for any other state or an unknown id. */
  markUndone(
    id: string,
    state: Extract<MissionActionState, 'undone' | 'undo_failed'>,
  ): MissionAction | null;
  getAction(id: string): MissionAction | null;
  findActionByKey(idempotencyKey: string): MissionAction | null;
  /** Rows still in `intent` whose heartbeat is strictly before `olderThanIso`, across missions, oldest first. */
  listIntents(olderThanIso: string): MissionAction[];
  /** Every `intent` row, across missions, oldest first. */
  listOpenIntents(): MissionAction[];
  /** Refreshes `heartbeat_at` of an `intent` row (the effect is still running); null for any other row. */
  heartbeatAction(id: string): MissionAction | null;
  /** True when this store handle's token is `token`, or `pid` exists on this host (`kill(pid, 0)`). Containers and PID namespaces make a foreign pid unreliable: see `reconcile`. */
  isHolderAlive(pid: number | null, token: string | null): boolean;
  /** Adds 1 to `reconcile_attempts` and stamps `last_reconcile_at` of an `intent` row; returns the new count, null for any other row. */
  bumpReconcile(id: string): number | null;
  listActions(missionId: string): MissionAction[];
  /** The backlog item whose goal is `goalId` (`goal_id` is UNIQUE), or null. */
  findBacklogByGoalId(goalId: string): BacklogItem | null;

  /** INSERT only; the schema refuses UPDATE, DELETE and a reused id. Refuses `parentId === id`. */
  appendEvent(input: NewMissionEvent): MissionEvent;
  /** With `limit`, the NEWEST N events, returned oldest first (as `getMessages({ limit })`). */
  listEvents(missionId: string, opts?: { limit?: number; sinceAt?: string }): MissionEvent[];
  /** One event by id (point lookup), or null. */
  getEvent(id: string): MissionEvent | null;
  /** True when the mission has an event of this kind that refs `refId`: an indexed `SELECT 1`, no row is read. */
  hasEvent(missionId: string, kind: MissionEventKind, refId: string): boolean;
  /** The first (oldest) event of this kind that refs `refId`, or null. Returns the full row, payload included (indexed lookup). */
  findEventByRef(missionId: string, kind: MissionEventKind, refId: string): MissionEvent | null;
  /** The event, then its descendants through `parent_id`, oldest first. Terminates on a parent cycle. */
  lineage(eventId: string): MissionEvent[];

  insertWakeup(input: NewMissionWakeup): MissionWakeup;
  listWakeups(missionId: string, state?: MissionWakeupState): MissionWakeup[];

  listReservations(missionId: string, day?: string): MissionReservation[];
  getReservation(id: string): MissionReservation | null;
  /**
   * Checks the per-mission day, per-mission total, one-off and cross-mission day ceilings against
   * committed spend and live holds, and inserts a `held` reservation, in ONE `BEGIN IMMEDIATE`
   * transaction (two handles on one file cannot both pass). Only `MissionBudget` calls it.
   */
  reserveBudget(input: NewBudgetReservation): ReserveBudgetResult;
  /** `held` to `spent` with the actual spend (may exceed the hold: the spend happened); null for any other state. */
  settleReservation(id: string, spentUsd: number): MissionReservation | null;
  /** `held` to `released`; null for any other state or while a linked action is `intent`, `unresolved` or `done`. */
  releaseReservation(id: string): MissionReservation | null;
  /** Spend and counted holds on UTC `day` (`YYYY-MM-DD`), for one mission or (no `missionId`) every mission on this host. */
  spentToday(day: string, missionId?: string): MissionDaySpend;

  insertReport(input: NewMissionReport): MissionReport;
  listReports(missionId: string, kind?: MissionReportKind): MissionReport[];
  /**
   * Moves a `composed` report to its outcome, and may attach its body and delivery. A report that
   * is not `composed` (sent, owed, skipped) is final, and so is a `composed` one whose `claimToken`
   * differs from `patch.claimToken`: this returns null and changes nothing.
   * Only `MissionReporter` calls it (`reporter.test.ts`, "single owner: reports").
   */
  settleReport(id: string, patch: MissionReportSettle): MissionReport | null;
  /**
   * One compare-and-set statement: claims a `composed` report whose lease is absent or past (or is
   * already `token`'s own) and returns it; `null` when the row is not `composed` or another claim is
   * live. Two handles on one file cannot both win. Pinned by `extensions/mission-store/src/__tests__/report-claim.test.ts`.
   */
  claimReport(id: string, claim: MissionReportClaim): MissionReport | null;

  /**
   * Runs `fn` in ONE write transaction (`BEGIN IMMEDIATE`), so a read, the events and the update
   * made inside it are all-or-nothing and no other handle on the same file writes in between: a
   * throw rolls back every row `fn` wrote. `fn` must be synchronous (a returned promise would
   * commit before it settles) and calls on the SAME store handle join the transaction. Pinned by
   * `extensions/mission-store/src/__tests__/atomic.test.ts`.
   */
  atomic<T>(fn: () => T): T;

  close(): void;
}

/**
 * The store port as every consumer (runner, charter service, surfaces) sees it: no row-update
 * method, so the row's state, level, mode and reasons cannot be written around the machine
 * (`extensions/mission-runner/src/__tests__/single-owner.test.ts`); no `appendEvent`, so events are
 * written only through `MissionAudit`; no `atomic` and no `close`, which belong to the composition
 * root and the machine (`extensions/mission-runner/src/__tests__/private-deps.test.ts`).
 */
export type MissionStoreNoUpdate = Omit<
  MissionStore,
  | 'updateMission'
  | 'appendEvent'
  | 'atomic'
  | 'close'
  | 'recordActionIntent'
  | 'settleAction'
  | 'markUndone'
  | 'bumpReconcile'
  | 'heartbeatAction'
  | 'reserveBudget'
  | 'settleReservation'
  | 'releaseReservation'
>;

/**
 * What `MissionActionLedger` and `MissionBudget` get: the action and reservation writers, `atomic`
 * (so an intent and its audit event commit together on the SAME handle) and the reads they need.
 * No mission-row writer, no `appendEvent` (events go through `MissionAudit`), no `close`.
 */
export type MissionLedgerStore = Pick<
  MissionStore,
  | 'atomic'
  | 'getMission'
  | 'recordActionIntent'
  | 'settleAction'
  | 'markUndone'
  | 'getAction'
  | 'findActionByKey'
  | 'listIntents'
  | 'listOpenIntents'
  | 'heartbeatAction'
  | 'isHolderAlive'
  | 'bumpReconcile'
  | 'getReservation'
  | 'listActions'
  | 'reserveBudget'
  | 'settleReservation'
  | 'releaseReservation'
  | 'listReservations'
  | 'spentToday'
>;

/** What `MissionAudit` gets: event appends and the reads they need, nothing that writes a mission row. */
export type MissionAuditStore = Pick<
  MissionStore,
  'getMission' | 'appendEvent' | 'getEvent' | 'listEvents' | 'lineage'
>;
