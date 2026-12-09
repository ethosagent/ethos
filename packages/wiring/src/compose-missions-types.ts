import type {
  CodingAgentRegistry,
  DecideInput,
  DecideResult,
  FyiSummary,
  GoalApprovalPort,
  LandPort,
  MissionBriefAdoptPort,
  MissionChange,
  MissionGoalPort,
  MissionIdeaPort,
  MissionLive,
  MissionNotify,
  MissionPosturePorts,
  MissionReportTurnPort,
  OpenQuestion,
  PreflightProbes,
  RevalidateResult,
  SaveCharterInput,
  SaveCharterResult,
  TickResult,
  WakeSummary,
} from '@ethosagent/mission-runner';
import type { GitExec, GitHubTokenPort } from '@ethosagent/tools-missions';
import type {
  BacklogItem,
  Constitution,
  CreateGoalInput,
  Goal,
  GoalStore,
  GoalVerificationStore,
  Logger,
  Mission,
  MissionActor,
  MissionCharter,
  MissionStore,
  MissionWakeEnqueueResult,
  MissionWakeRequest,
  Storage,
} from '@ethosagent/types';
import type { MissionActRuntime } from './compose-missions-act';
import type { MissionExportExtras, MissionGoalAudit } from './compose-missions-export';
import type { MissionGoalHoldPort } from './compose-missions-hold';
import type { SendQuestionCard, UndoneAction } from './compose-missions-questions';
import type { WakeTurnPort } from './compose-missions-wake-drain';
import type { DisposerStack } from './disposer-stack';
import type { LazyInitiativeStore } from './initiatives';
import type { MissionHostPorts } from './mission-act-wiring';
import type { MissionThinkTurnDeps } from './mission-think-turn';

// The public types of `composeMissions`. `compose-missions.ts` re-exports every name here, so
// importers keep using `./compose-missions`.

export interface ComposeMissionsDeps {
  storage: Storage;
  dataDir: string;
  log: Logger;
  personalities: { get(id: string): { id: string } | undefined };
  /** Think's ledger. Only `store` (link write, briefs) and `missionLinks` (link read) are used. */
  initiatives: Pick<LazyInitiativeStore, 'store' | 'missionLinks' | 'ready'>;
  /** Act's goal ledger: `create` makes a mission goal, `list` dedupes it, `get` reads a goal's origin for the session resolver. */
  goalStore: {
    create(input: CreateGoalInput): { id: string };
    list: GoalStore['list'];
    findBySourceSession?: GoalStore['findBySourceSession'];
    get(
      id: string,
    ):
      | (Pick<Goal, 'origin' | 'verificationLevel' | 'verifiedSha' | 'status'> &
          Partial<
            Pick<
              Goal,
              'maxAttempts' | 'acceptanceCriteria' | 'errorText' | 'planMd' | 'resumeCount'
            >
          >)
      | null;
    /** The verifier-first draft read (`GoalVerificationStore`); the YOLO checks approver needs it. */
    latestDraft?: GoalVerificationStore['latestDraft'];
    /**
     * REQUIRED, with `listReviews`, `getAttempts` and `getLock`: the landing gate reads them (`landableAt`,
     * mission-verified-sha.ts), so an optional one would silently turn a person's or YOLO's accept off.
     * A goal's events also carry the needs_review reason the YOLO approver reports (read-only).
     */
    getEvents: GoalStore['getEvents'];
    /** The newest structural event of a goal (`MissionsRuntime.liveOf`); absent, `getEvents` is scanned. */
    latestEventOf?: GoalStore['latestEventOf'];
    /** A goal's review rows: who accepted which attempt, and by which surface (`LandableReads`). */
    listReviews: GoalVerificationStore['listReviews'];
    /** A goal's attempts and its lock: the verdict, threshold and attempt count the gate and a YOLO review decision read (read-only). */
    getAttempts: GoalStore['getAttempts'];
    getLock: GoalVerificationStore['getLock'];
    /**
     * Writes a person's review row: the owner's "Land" answer to `land_yolo_accepted` (`MissionLander`). Absent,
     * that question is never asked and a YOLO-accepted goal left unmerged when YOLO turned off stays `yolo_off`.
     */
    recordReview?: GoalVerificationStore['recordReview'];
  };
  /**
   * Runs `git_push` or `git_merge` for a goal's synthetic `goal:<id>:land` session through the grant
   * gate and the tool (`composeLoopMissions`). Absent, nothing lands (`MissionLander` is not built).
   */
  landTool?: LandPort['call'];
  /** Locks a YOLO mission goal's drafted checks (`createGoalChecksApprover`). Absent, such a goal waits for a person. */
  goalApproval?: GoalApprovalPort;
  /** The loop the Think turns (pre-mortem, version plan) run on; absent, a version never plans or locks past v0. */
  thinkLoop?: Pick<MissionThinkTurnDeps, 'loop' | 'registeredTools'>;
  /**
   * The session row id to its key (`SessionStore.getSession`). The grant gate and the decider read
   * the hook payload's `sessionId`; without this a mission session cannot be told from any other, so
   * a loop host MUST pass it (`composeLoopMissions` does).
   */
  sessionKeyOf?: (sessionId: string) => Promise<string | null>;
  /** The GitHub installation token source for `pr_open`. Absent: UNBOUND, `pr_open` answers `no_github_credential` (plan H1). */
  githubTokens?: GitHubTokenPort;
  /** `git` in the mission's box, for the `git_push` undo port. Absent: no `git_push` undo. */
  gitExec?: GitExec;
  /** The L2/L3 ports (`pr_merge`, `deploy`, `rollback`, their undo ports and probe). Absent: all unbound. */
  ports?: MissionHostPorts;
  disposers: DisposerStack;
  /**
   * Environment probes. A save and a tick call only `personalityExists` (`environment: false`);
   * the rest belong to the "Check setup" surfaces (Task 1.9) and reject until they are supplied.
   */
  probes?: Partial<PreflightProbes>;
  defaultSandboxProvider?: () => Promise<string | undefined>;
  /**
   * What the sandbox posture needs from the machine (`assertMissionPosture`). Absent: no level 1+
   * mission activates, resumes or ticks (`posture_unchecked`, fail closed;
   * `compose-missions-posture.test.ts`). Its `defaultSandboxProvider` is used when
   * `defaultSandboxProvider` above is unset.
   */
  posture?: MissionPosturePorts;
  /**
   * The registered ACP runner names (`resolveMissionCodingAgent`): a save, an activation and every
   * tick refuse or pause a level 1+ mission whose `workspace.coding_agent` is not in it. Absent:
   * not checked here.
   */
  codingAgents?: CodingAgentRegistry;
  /** Test override of the per-goal estimate; absent reads the mission's charter (`goalCapUsd`). */
  estimateUsd?: (item: BacklogItem, charter?: MissionCharter) => number;
  /**
   * `GoalRunner.startGoal`, late-bound by the loop host (`composeLoopMissions`): a mission goal is
   * started right after it is created. Absent (a surface with no goal runner: the CLI, the web
   * API): the goal is only created, and whichever host owns a runner starts it.
   */
  startGoal?: (goalId: string) => Promise<void>;
  /**
   * `GoalRunner.hold` and `resume`, late-bound with `startGoal`: each tick parks the running goals of a
   * mission that cannot act and resumes the ones it parked (`holdPass`, ./compose-missions-hold). Absent:
   * no goal is held from this host.
   */
  goalHold?: MissionGoalHoldPort;
  /**
   * Runs a woken mission turn (`createMissionWakeTurn`), bound by the loop host. The tick drains the
   * wake queue only with it (`createWakeDrain`); absent (the CLI, the web API), wakes stay queued
   * for the host that has a loop.
   */
  wakeTurn?: WakeTurnPort;
  /**
   * Tell: the report turn (`createMissionReportTurn`). Absent means no reports are composed. The
   * send is bound later, with `MissionsRuntime.setNotify`: until then a mission whose
   * `delivery.owner_channel` names a chat reports nothing and tries again at the next tick, while
   * `local` reports are stored at once.
   */
  reportTurn?: MissionReportTurnPort;
  /**
   * True when `chatId` is `platform`'s configured owner DM (`channel_filter.<platform>.ownerUserId`;
   * compose-loop-missions.ts binds `outbox.ownerTarget`). Absent: only `local` reports run `private`; an
   * external chat runs `shared`, so a group never gets private memory.
   */
  isOwnerDm?: (platform: string, chatId: string) => boolean;
  /** Per-turn timeout of a report turn, default `REPORT_TURN_TIMEOUT_MS` (120 s). */
  reportTurnTimeoutMs?: number;
  /** The clock reports read; default the system clock. */
  now?: () => Date;
  /** The zone `cadence.report` is read in when the charter names none; default the host's zone. */
  timeZone?: () => string;
  /** How long a write path (save, revalidate, transition) waits for the mission write lock. Default 15 s. */
  writeLockWaitMs?: number;
  /**
   * When `settleGoal` and `landNow` try the write lock again after finding it busy (they never wait on it).
   * Default `SETTLE_RETRY_MS` (2, 5, 10 and 20 s); after the last one the tick takes over. Test seam.
   */
  settleRetryMs?: readonly number[];
  /** Reads of the goal store for `exportExtras`. Absent: a mission with goal-linked items exports `goals: null`. */
  goalAudit?: () => Promise<MissionGoalAudit | undefined>;
  /** Test seam for the level cap (`MAX_AVAILABLE_LEVEL`); production code leaves it unset. */
  maxAvailableLevel?: number;
}

export interface LinkSummary {
  linked: string[];
  unlinked: string[];
  /** Initiatives left alone: linked to another mission, or not in the ledger. */
  refused: Array<{
    initiativeId: string;
    code: 'initiative_linked_elsewhere' | 'initiative_unknown' | 'initiative_wrong_personality';
  }>;
}

export type MissionsSaveInput = SaveCharterInput & {
  /** The owner confirms taking an initiative that another mission holds. Ignored for a non-owner actor. */
  confirmLinkElsewhere?: boolean;
};
export type MissionsSaveResult =
  | (Extract<SaveCharterResult, { ok: true }> & { links: LinkSummary })
  | Extract<SaveCharterResult, { ok: false }>;

export type MissionsTickReport =
  | { skipped: 'disabled' | 'disposed'; result?: undefined }
  | { skipped: 'locked'; holderPid: number | null; message: string; result?: undefined }
  | { skipped?: undefined; result: TickResult };

/**
 * The reads a surface may make. An explicit projection (`readView`), not the store: no writer of any
 * kind, `appendEvent` included, is on it at run time (`compose-missions.test.ts`, "open() returns a
 * read-only projection").
 */
export type MissionsReadView = Pick<
  MissionStore,
  | 'getMission'
  | 'listMissions'
  | 'getVersion'
  | 'listVersions'
  | 'listMilestones'
  | 'listBacklog'
  | 'listActions'
  | 'listEvents'
  | 'getEvent'
  | 'hasEvent'
  | 'lineage'
  | 'listWakeups'
  | 'listReservations'
  | 'listReports'
>;

/** What surfaces (Tasks 1.9+) get from `open()`: reads only. Writes go through `save` and `transition`, which hold the mission write lock. */
export interface MissionsParts {
  view: MissionsReadView;
}

/** What `settleGoal` / `landNow` did: ran under the lock, found it busy, or had nothing to run on. */
export type SoonResult = 'settled' | 'busy' | 'skipped';

export interface MissionsRuntime {
  /** One tick under the cross-process lock; nothing opens while `missions.enabled` is absent and no ledger exists. */
  tick(): Promise<MissionsTickReport>;
  /**
   * The only charter write path; reconciles initiative links after the charter commits. Refuses
   * `missions_disabled` (building nothing) while missions are off and no ledger exists, and
   * `missions_disposed` after `dispose`.
   */
  save(input: MissionsSaveInput): Promise<MissionsSaveResult>;
  /** The load-time charter check; reconciles links when it passes. Refuses `missions_disabled` while missions are off. */
  revalidate(missionId: string, snapshot?: Constitution): Promise<RevalidateResult>;
  /**
   * A read-only view of the ledger. Opens it on first use, except while missions are off and no
   * ledger exists: then an empty view, and no db is created. Throws `missions_disposed` after `dispose`.
   */
  open(): Promise<MissionsParts>;
  /**
   * The only state-change path for surfaces (pause, resume, stop, activate): `MissionStateMachine.transition`
   * under the mission write lock. `null` when the lock stayed busy (another process is ticking or saving).
   * Throws like the machine on an illegal move, and `missions_disabled` / `missions_disposed` when
   * the runtime cannot take it. A move to `stopped` or `ended` releases the mission's initiative links.
   */
  transition(
    missionId: string,
    change: MissionChange,
    actor: MissionActor,
    extra?: Record<string, unknown>,
  ): Promise<Mission | null>;
  /**
   * Binds (or, with `undefined`, unbinds) the sender for reports to an external chat. The gateway
   * host calls it once it has a gateway, the way `InitiativeRuntime.setNotify` does.
   */
  setNotify(notify: MissionNotify | undefined): void;
  /**
   * Binds (or unbinds) the sender of question and FYI cards to an external owner chat (the gateway
   * host, apps/ethos/src/lib/mission-wiring.ts). Unbound, the text goes through `setNotify` instead.
   */
  setQuestionCardSender(send: SendQuestionCard | undefined): void;
  /** The open questions of a mission (reads only; empty while missions are off and no ledger exists). */
  openQuestions(missionId: string): Promise<OpenQuestion[]>;
  /** The FYIs the mission wrote for the owner, newest first (reads only; empty while missions are off). */
  recentFyis(missionId: string): Promise<FyiSummary[]>;
  /**
   * An event source's door into the wake queue (`WakeQueue.enqueue`) under the write lock. `null`
   * when the lock stayed busy; `mission_not_found` while missions are off. Never runs a turn.
   */
  enqueueWake(
    req: MissionWakeRequest,
    actor: MissionActor,
  ): Promise<MissionWakeEnqueueResult | null>;
  /**
   * What `ethos missions export` adds to the ledger rows: the mission's caps and its goal attempts
   * with check results, judge votes and evidence rows. Reads only; `null` while missions are off.
   */
  exportExtras(missionId: string): Promise<MissionExportExtras | null>;
  /**
   * One mission's live view (plan B1, `missionLiveOf`): the now line, each work item's goal phase and the
   * mission-level feed, with a digest. Reads only; `null` while missions are off or when the mission does
   * not exist. The web's `/sse/missions/:id/live` and `ethos missions watch` poll it.
   */
  liveOf(missionId: string): Promise<MissionLive | null>;
  /** The mission's wake-ups, newest first (reads only; empty while missions are off). */
  recentWakes(missionId: string): Promise<WakeSummary[]>;
  /**
   * The owner answers a question, skips it, or overrides an FYI (`MissionDecisionService.decide`:
   * owner actors only, `owner_required`), under the write lock. `null` when the lock stayed busy.
   * Throws `missions_disabled` / `missions_disposed`.
   */
  answerQuestion(input: DecideInput): Promise<DecideResult | null>;
  /** Audit row for a card tap by someone who is not the owner. Best effort; never throws for a disabled runtime. */
  recordRefusedTap(input: {
    questionId?: string;
    missionId?: string;
    platform: string;
    userId: string | undefined;
  }): Promise<void>;
  /**
   * Reverts one ledger action as the owner (`MissionActionLedger.undo`) under the write lock; `null`
   * when busy. `action` is the new `undo` row (`UndoneAction`); a refusal carries the ledger's code
   * (`not_reversible`, `already_undone`, `owner_required`, ...).
   */
  undoAction(
    actionId: string,
    actor: MissionActor,
    via?: { keyId: string },
  ): Promise<{ ok: true; action: UndoneAction } | { ok: false; code: string } | null>;
  /**
   * Re-applies one undone `git_push` / `git_merge` as the owner (`MissionActionLedger.redo`) under the
   * write lock; `null` when busy. `action` is the new redo row; a refusal carries the ledger's or the
   * redo port's code (`not_undone`, `not_verified`, `not_fast_forward`, `owner_required`, ...).
   */
  redoAction(
    actionId: string,
    actor: MissionActor,
  ): Promise<{ ok: true; action: UndoneAction } | { ok: false; code: string } | null>;
  /**
   * The owner lifts the circuit breaker's pause on one action class under the write lock; `null`
   * when busy. A refusal carries a code: `owner_required`, `not_paused`, `mission_not_found`.
   */
  resumeClass(
    missionId: string,
    cls: string,
    actor: MissionActor,
  ): Promise<{ ok: true } | { ok: false; code: string } | null>;
  /**
   * The owner adopts or rejects one proposed backlog item, or retries a failed one
   * (`MissionStateMachine.decideIdea`: one `decision` event and the item's new state in one
   * transaction), under the write lock. `null`
   * when the lock stayed busy. Throws like the machine (`owner_required`, `illegal_transition`,
   * `backlog_item_not_found`) and `missions_disabled` / `missions_disposed`.
   */
  decideIdea(
    missionId: string,
    itemId: string,
    decision: 'adopt' | 'reject' | 'retry',
    actor: MissionActor,
    reason?: string,
  ): Promise<BacklogItem | null>;
  /**
   * Event-driven settle of ONE mission goal (`goal_awaiting_human`, registered by `composeLoopMissions`): tries
   * the write lock WITHOUT waiting, finds the backlog item by `goalId` and runs `MissionGoalApprover.settle`
   * with YOLO re-read under the lock. YOLO off (or no approver, an inactive mission, a goal that is not this
   * mission's) decides nothing: the tick reports it as before. A busy lock is tried again at
   * `settleRetryMs` (2/5/10/20 s), then left to the tick. `settled`: it ran under the lock; `busy`: a retry is
   * scheduled or the retries ran out; `skipped`: missions are off or the runtime is disposed.
   */
  settleGoal(goalId: string): Promise<SoonResult>;
  /**
   * Lands a mission's verified work now (`MissionLander.landVerified` under the write lock, same try and
   * retries as `settleGoal`), called when a mission goal ends `completed` so landing does not wait for the tick.
   */
  landNow(missionId: string): Promise<SoonResult>;
  /** The ports bound to the initiative and goal stores. */
  ports: { briefs: MissionBriefAdoptPort; goals: MissionGoalPort; ideas: MissionIdeaPort };
  /**
   * The Act half for a loop host (gate, decider seams, ACP deps, ledger): opens the ledger lazily and
   * only for a mission's session. `composeLoopMissions` registers `act.gate` first on the loop's hooks.
   */
  act: MissionActRuntime;
  /** Refuses every entry point from now on, waits for the ones in flight, then closes the store. Idempotent. */
  dispose(): Promise<void>;
}
