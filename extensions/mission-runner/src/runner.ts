import type {
  BacklogItem,
  Constitution,
  Mission,
  MissionCharter,
  MissionStoreNoUpdate,
} from '@ethosagent/types';
import { type ActBridge, type MissionGoalPort, ShadowBridge } from './act/bridge';
import type { MissionGoalApprover } from './act/goal-approval';
import type { MissionLander } from './act/land';
import {
  type CodingAgentRegistry,
  type PostureResult,
  resolveMissionCodingAgent,
} from './act/posture';
import type { MissionVersions } from './act/versions';
import { charterToday, hostTimeZone } from './charter';
import type { MissionCharterService } from './charter-service';
import type { MissionStateMachine } from './state-machine';
import type { MissionAudit } from './tell/audit';
import { type BlockedFacts, BlockedTracker, failedMessage } from './tell/blocked';
import type { MissionReportCharter, MissionReporter, ReportJob, ReportLock } from './tell/reporter';
import { briefIntake, type MissionBriefPort } from './think/brief-intake';
import { featureDiscovery, type MissionIdeaPort } from './think/feature-discovery';
import type { MissionPlanner } from './think/version-plan';
import { yoloActive } from './yolo-active';

type RunnerStore = Pick<
  MissionStoreNoUpdate,
  | 'getMission'
  | 'listMissions'
  | 'listBacklog'
  | 'hasEvent'
  | 'getEvent'
  | 'listEvents'
  | 'insertBacklogItem'
> &
  /** Read by `BlockedTracker` for the version and budget reasons; a store without them skips those two. */
  Partial<Pick<MissionStoreNoUpdate, 'listVersions' | 'spentToday'>>;

/**
 * Think's read side as the tick uses it (D3). `available` is false while the initiative ledger does
 * not exist, so a tick never creates it; the ports then read the linked initiatives' briefs and
 * findings. Bound in `composeMissions`, so this package imports no ledger.
 */
export interface MissionThinkPorts {
  available(): Promise<boolean>;
  briefs: MissionBriefPort;
  ideas: MissionIdeaPort;
}

export interface MissionRunnerDeps {
  store: RunnerStore;
  /** The single owner of mission state; the runner never writes a mission row itself. */
  machine: Pick<MissionStateMachine, 'transition'>;
  /** The single writer of events; the runner never appends to the store itself. */
  audit: Pick<MissionAudit, 'append'>;
  /** `revalidate` is the load-time charter check the tick runs for each active mission. */
  charters: Pick<MissionCharterService, 'revalidate'> &
    Partial<Pick<MissionCharterService, 'load'>>;
  /** Read once per tick, so the kill switch takes effect at the next tick. */
  constitution: () => Promise<Constitution>;
  goals: MissionGoalPort;
  estimateUsd: (item: BacklogItem, charter?: MissionCharter) => number;
  /**
   * Tell: plans a mission's report during its tick (under the caller's lock) and runs it in
   * `flushReports`. Absent means no reports. `load` on `charters` lets a paused, stopped or ended
   * mission still report; without it only active missions do.
   */
  reporter?: Pick<MissionReporter, 'plan' | 'run'> &
    Partial<Pick<MissionReporter, 'owesFinalReport'>>;
  /**
   * Think intake, run for each active mission that passed its load-time check: `briefIntake` (one
   * `suggestion` event per brief option) then `featureDiscovery` (proposed backlog items). Both
   * dedupe, so a tick repeats nothing. Absent: no intake. Pinned by `packages/wiring/src/__tests__/compose-missions-links.test.ts`, "Think intake".
   */
  think?: MissionThinkPorts;
  /**
   * The posture check (`createMissionPosture`), run for each active mission at level 1 and up. Absent
   * means none is wired, so such a mission pauses `posture_unchecked` (fail closed).
   */
  posture?: (mission: Mission, charter: MissionCharter) => Promise<PostureResult>;
  /**
   * The registered ACP runners, read for each active mission at level 1 and up
   * (`resolveMissionCodingAgent`). Absent: the coding agent is not checked here (a save and the
   * preflight still check it).
   */
  codingAgents?: CodingAgentRegistry;
  /**
   * Act (level 1 and up): `ActBridge.run`, called after the posture and coding-agent checks pass.
   * Absent: a level 1+ mission adopts and starts nothing. Level 0 never reaches it
   * (`runner-act-bridge.test.ts`).
   */
  act?: Pick<ActBridge, 'run'>;
  /**
   * Version progression (`MissionVersions`), run for each level 1+ mission before the bridge: under
   * YOLO the next version is locked at once, in standard mode the owner is asked once. Absent: no
   * version moves. Pinned by `mission-yolo-never-waits.test.ts`.
   */
  versions?: Pick<MissionVersions, 'advance' | 'markStarted'> &
    Partial<Pick<MissionVersions, 'achieveIfDone'>>;
  /**
   * The version planner (`MissionPlanner`), run after `advance` and before the bridge: a locked or
   * in-progress current version with no plan item gets its items (`think/version-plan.ts`). Absent: no
   * plan is written, so only owner and brief items run. Pinned by `plan-adopt.test.ts`.
   */
  planner?: Pick<MissionPlanner, 'ensure'>;
  /**
   * Lands verified plan work (`act/land.ts`), level 2+, after the bridge and before the achieve step.
   * Absent: nothing lands, so no level 2 version is ever achieved. Pinned by `mission-land.test.ts`.
   */
  lander?: Pick<MissionLander, 'landVerified'>;
  /**
   * Locks the checks a YOLO mission's goal drafted (`act/goal-approval.ts`, owner decision 4), after
   * the bridge started the goals. Absent: a goal that parks in `awaiting_approval` waits for a person.
   */
  goalApprover?: Pick<MissionGoalApprover, 'approveParked'>;
  /**
   * The caller's write lock, when it gives it back during a slow Think turn (`outsideTickLock`). `yielding`: such a call is running, so a mission's tick timeout waits for it
   * (each call has its own timeout). `lost`: the lock could not be taken again, so the tick stops and
   * writes nothing. Absent: the caller holds its lock throughout. Pinned by `tick-lock-yield.test.ts`.
   */
  tickLock?: {
    yielding(): boolean;
    lost(): boolean;
    /**
     * One run per mission (`#bounded`): inside `enter`, `lost()` is also true once `signal` aborts
     * (an abandoned run cannot give the lock back), and the scope's `yielding()` is that run's own.
     * Absent: `yielding()` is binding-wide and an abandoned run is not told apart.
     */
    scope?(): {
      enter<T>(signal: AbortSignal, fn: () => Promise<T>): Promise<T>;
      yielding(): boolean;
    };
  };
  /** The clock `stop.ends_on` is read against; default the system clock. */
  now?: () => Date;
  /** The zone `stop.ends_on` is read in when the charter names none; default the host's zone. */
  timeZone?: () => string;
  /** Where a mission's failure in a tick is reported; the other missions still run. Should not throw; if it does, the tick counts it in `onErrorFailures` and goes on. */
  onError: (missionId: string, err: unknown) => void;
  /**
   * How long one mission's tick work may run before the tick moves on to the next mission
   * (default `MISSION_TICK_TIMEOUT_MS`). Pinned by `many-missions.test.ts`.
   */
  tickTimeoutMs?: number;
}

/** One mission's tick work is given up on after this long; the other missions' ticks go on. */
export const MISSION_TICK_TIMEOUT_MS = 60 * 1000;

export type TickOutcome =
  | 'paused_disabled'
  | 'paused_charter'
  | 'shadow'
  | 'acted'
  | 'idle'
  | 'stale'
  | 'ended'
  | 'error';
export interface TickResult {
  enabled: boolean;
  /** How many times `onError` itself threw during this tick. */
  onErrorFailures: number;
  /** `code` is set on outcome `error` when the cause is known (`mission_not_found`). */
  missions: Array<{ id: string; outcome: TickOutcome; code?: string }>;
}

type Settled = { outcome: TickOutcome; code?: string };

/** Consecutive `stale` ticks after which a mission is paused (a save landed under every check). */
export const MAX_STALE_TICKS = 5;

export const MISSIONS_DISABLED = 'missions_disabled';

/** Error code (message prefix) for a paused, stopped or ended mission that owes a report but whose charter cannot be read. */
export const REPORT_CHARTER_UNAVAILABLE = 'report_charter_unavailable';

/** What a final report is composed with when the charter cannot be read: nothing leaves the machine. */
const LOCAL_ONLY: MissionReportCharter = { delivery: { owner_channel: 'local' } };

/**
 * The mission tick. It owns no state: every state, level and mode change goes through
 * `MissionStateMachine` (`single-owner.test.ts` greps that no other file here writes a mission row).
 *
 * `tick` (pinned by `runner-tick.test.ts`, `runner-review-fixes.test.ts`, `mission-kill-switch.test.ts`,
 * `shadow.test.ts`):
 * - reads the constitution once; when `missions.enabled` is not `true` every active mission is paused
 *   with code `missions_disabled` and one `state_changed` event, and nothing else runs.
 * - when enabled, first resumes (actor `system`) ONLY missions paused with code `missions_disabled`,
 *   so re-enabling the kill switch restarts what it stopped; an owner pause or a charter pause is
 *   never auto-resumed. A resumed mission is revalidated in the same tick.
 * - calls `MissionCharterService.revalidate` with the tick's constitution for each active mission;
 *   one that no longer validates is paused and skipped. A mission whose row sha no longer equals the
 *   sha `revalidate` validated (a save landed mid-check) is skipped this tick with outcome `stale`
 *   (`charter-cas.test.ts`).
 * - `stop.ends_on`: once today (in `cadence.timezone`, else the host zone) is past it, an active mission
 *   (after its check) and a paused one move to `ended` as `system` with stop code `stop_condition`;
 *   the final report follows through `#planFinal` (`ends-on.test.ts`).
 * - Think intake (`MissionThinkPorts`): `briefIntake` then `featureDiscovery` for each active mission
 *   that passed its check, inside the caller's lock; a failure is reported and the tick goes on.
 * - at level 0 runs the shadow bridge, which executes nothing. Levels 1 and up do nothing yet (P2);
 *   `checkCharterAgainstConstitution` refuses level 4 and above at save and load (`MAX_AVAILABLE_LEVEL` is 3).
 * - a mission whose check is `stale` (a save landed under it) gets an `fyi` per stale tick and, after
 *   `MAX_STALE_TICKS` in a row, is paused as `system` with `charter_invalid` (`secrev3-fixes.test.ts`,
 *   SF-6; the count is in memory and resets on restart).
 * - isolates missions: one that throws is reported to `onError`, gets outcome `error`, and the rest run;
 *   an `onError` that itself throws is counted in `onErrorFailures` and cannot abort the tick
 *   (`state-machine-hardening.test.ts`, S-F).
 * - the kill-switch pass re-reads each row and skips a mission that is no longer `active` (an owner
 *   pause that landed mid-tick is never relabelled); the machine refuses a weaker pause code anyway.
 * - one tick at a time per runner: a `tick()` while one is in flight returns that promise.
 * Limitation: the in-flight guard is per runner instance. Two processes, or two runners on one db,
 * can still overlap; exclusion across them is the cross-process write lock the caller holds (`tryAcquireMissionWriteLock`, `composeMissions.tick`; `compose-missions.test.ts`, "two runners on one db").
 */

export class MissionRunner {
  // ES-private (not TS `private`): no property path reaches the store view, the machine or the audit.
  readonly #deps: MissionRunnerDeps;
  readonly #shadow: ShadowBridge;
  #inflight: Promise<TickResult> | null = null;
  #failures = 0;
  /** Report jobs planned by the tick, waiting for `flushReports`. */
  readonly #jobs: ReportJob[] = [];
  /** Consecutive stale ticks per mission. In memory only: a restart starts every count at 0. */
  readonly #staleTicks = new Map<string, number>();
  /** Missions whose tick work timed out and has not settled yet (`#bounded`). */
  readonly #hung = new Set<string>();
  /** Missions whose kill-switch resume hit `max_concurrent_reached`; reported once, not per tick. */
  readonly #warnedConcurrent = new Set<string>();

  /** Missions whose charter could not be read for a final report; logged once per process, not per tick. */
  readonly #warnedUnavailable = new Set<string>();

  /** Turns what each acting tick saw into `blocked` events (`tell/blocked.ts`); its counts are in memory. */
  readonly #blocked: BlockedTracker;

  /** How many times `onError` itself threw, over the runner's life; each tick also reports its own count. */
  get onErrorFailures(): number {
    return this.#failures;
  }

  constructor(deps: MissionRunnerDeps) {
    this.#deps = deps;
    this.#shadow = new ShadowBridge({
      store: deps.store,
      audit: deps.audit,
      estimateUsd: deps.estimateUsd,
    });
    this.#blocked = new BlockedTracker({
      store: deps.store,
      audit: deps.audit,
      ...(deps.now !== undefined ? { now: deps.now } : {}),
    });
  }

  /**
   * `deferReports`: plan the reports but leave their turns and sends to `flushReports`, so the
   * caller can release its write lock first (`composeMissions`; `compose-missions-lifecycle.test.ts`, "report turns run outside the write lock"). Without it
   * the tick flushes before it returns.
   */
  tick(opts: { deferReports?: boolean } = {}): Promise<TickResult> {
    if (this.#inflight !== null) return this.#inflight;
    const run = this.#run(opts.deferReports === true).finally(() => {
      this.#inflight = null;
    });
    this.#inflight = run;
    return run;
  }

  async #run(deferReports: boolean): Promise<TickResult> {
    const { store } = this.#deps;
    const constitution = await this.#deps.constitution();
    const enabled = constitution.missions?.enabled === true;
    const failuresBefore = this.#failures;
    const result: TickResult = { enabled, onErrorFailures: 0, missions: [] };
    if (enabled) this.#resumeDisabled(constitution.missions?.maxConcurrent);
    for (const mission of store.listMissions({ state: 'active' })) {
      if (this.#deps.tickLock?.lost() === true) break;
      try {
        const settled = await this.#bounded(mission.id, (signal) =>
          this.#tickMission(mission, enabled, constitution, signal),
        );
        if (settled !== null) {
          const outcome = this.#trackStale(mission.id, settled.outcome);
          result.missions.push({ id: mission.id, ...settled, outcome });
        }
      } catch (err) {
        this.#report(mission.id, err);
        result.missions.push({ id: mission.id, outcome: 'error' });
      }
    }
    if (enabled && this.#deps.tickLock?.lost() !== true) {
      await this.#endPausedExpired(result);
      await this.#planFinal();
    }
    if (!deferReports) await this.flushReports();
    result.onErrorFailures = this.#failures - failuresBefore;
    return result;
  }

  /**
   * Runs the report jobs the last ticks planned: the LLM turn with `signal` and no lock, then each
   * store write under `lock` (`MissionReporter.run`). Failures are reported, never thrown. Once
   * `signal` aborts, no further job starts (`reporter-claim.test.ts`, "flushReports starts no job ..."); the unrun jobs' claims
   * expire on their own lease (`MissionReporter`, "Limitations").
   */
  async flushReports(ctx: { signal?: AbortSignal; lock?: ReportLock } = {}): Promise<void> {
    const { reporter } = this.#deps;
    const jobs = this.#jobs.splice(0);
    if (reporter === undefined) return;
    for (const job of jobs) {
      if (ctx.signal?.aborted) break;
      try {
        await reporter.run(job, ctx);
      } catch (err) {
        this.#report(job.mission.id, err);
      }
    }
  }

  /**
   * One mission's tick work, given up on after `tickTimeoutMs` so a hang (a port that never answers)
   * cannot hold up the other nine missions: the timeout throws `tick_timeout`, which the tick loop
   * reports and counts as outcome `error`. The abandoned work cannot be cancelled, but its `signal`
   * aborts and `#tickMission` checks it before each write phase, so a hung tick that wakes up later
   * writes nothing more (`many-missions.test.ts`, "writes nothing once the tick timed out ..."). The
   * mission is skipped (`tick_running`) until the work settles, so two runs never overlap on one
   * mission in this process.
   * Limitation: `#hung` is per process, so an abandoned tick can overlap a tick in another process;
   * a write already in flight when the signal aborts still lands.
   */
  async #bounded(
    id: string,
    work: (signal: AbortSignal) => Promise<Settled | null>,
  ): Promise<Settled | null> {
    if (this.#hung.has(id)) return { outcome: 'error', code: 'tick_running' };
    const abort = new AbortController();
    const scope = this.#deps.tickLock?.scope?.();
    const run =
      scope === undefined
        ? work(abort.signal)
        : scope.enter(abort.signal, () => work(abort.signal));
    const ms = this.#deps.tickTimeoutMs ?? MISSION_TICK_TIMEOUT_MS;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<'timeout'>((resolve) => {
      // A call that runs with the caller's lock given back has its own timeout: wait for it.
      const arm = () => {
        timer = setTimeout(
          () =>
            (scope?.yielding() ?? this.#deps.tickLock?.yielding()) === true
              ? arm()
              : resolve('timeout'),
          ms,
        );
        timer.unref?.();
      };
      arm();
    });
    try {
      const done = await Promise.race([run, timeout]);
      if (done !== 'timeout') return done;
    } finally {
      clearTimeout(timer);
    }
    abort.abort();
    this.#hung.add(id);
    run.then(
      () => this.#hung.delete(id),
      (err) => {
        this.#hung.delete(id);
        this.#report(id, err);
      },
    );
    throw new Error(`tick_timeout: mission ${id} tick work ran past ${ms} ms`);
  }

  /** Resumes missions the kill switch paused; anything else paused stays paused. */
  #resumeDisabled(maxActive: number | undefined): void {
    for (const mission of this.#deps.store.listMissions({ state: 'paused' })) {
      if (mission.pausedReasonCode !== MISSIONS_DISABLED) continue;
      try {
        const current = this.#deps.store.getMission(mission.id);
        if (current?.state !== 'paused' || current.pausedReasonCode !== MISSIONS_DISABLED) continue;
        // The machine records `resumed_from` itself.
        this.#deps.machine.transition(
          mission.id,
          { state: 'active', ...(maxActive !== undefined ? { maxActive } : {}) },
          'system',
        );
      } catch (err) {
        // The ceiling stays full tick after tick: one report per mission (`max-concurrent.test.ts`,
        // "reports max_concurrent_reached once per mission across ticks").
        if (err instanceof Error && err.message.startsWith('max_concurrent_reached')) {
          if (this.#warnedConcurrent.has(mission.id)) continue;
          this.#warnedConcurrent.add(mission.id);
        }
        this.#report(mission.id, err);
      }
    }
  }

  /** Tell: plans the report after the tick's work. A failure is reported and never fails the tick. */
  async #tell(mission: Mission, charter: MissionReportCharter): Promise<void> {
    const { reporter } = this.#deps;
    if (reporter === undefined) return;
    try {
      const job = await reporter.plan(mission, charter);
      if (job !== null) this.#jobs.push(job);
    } catch (err) {
      this.#report(mission.id, err);
    }
  }

  /**
   * Paused, stopped and ended missions still deliver a pending report and owe one for the move into
   * that state (`MissionReporter.plan`). Their charter is read without validation, and only when it
   * is the saved file (`MissionCharterService.load`).
   */
  async #planFinal(): Promise<void> {
    const { store, charters, reporter } = this.#deps;
    if (reporter === undefined || charters.load === undefined) return;
    for (const state of ['paused', 'stopped', 'ended'] as const) {
      for (const listed of store.listMissions({ state })) {
        try {
          const mission = store.getMission(listed.id);
          if (mission === null || mission.state === 'active' || mission.state === 'draft') continue;
          // Cheap store check first: a mission that owes nothing is not loaded from disk each tick.
          if (reporter.owesFinalReport?.(mission) === false) continue;
          const charter = await charters.load(mission.id);
          if (charter !== null) await this.#tell(mission, charter);
          else {
            // An unreadable charter names no trusted channel: the owner still gets the report, but
            // only on `local` (`reporter-paused.test.ts`, "an unreadable charter reports to local only").
            if (!this.#warnedUnavailable.has(mission.id)) {
              this.#warnedUnavailable.add(mission.id);
              this.#report(
                mission.id,
                new Error(`${REPORT_CHARTER_UNAVAILABLE}: ${mission.id} (${mission.state})`),
              );
            }
            await this.#tell(mission, LOCAL_ONLY);
          }
        } catch (err) {
          this.#report(listed.id, err);
        }
      }
    }
  }

  /** Calls `onError`; a throwing reporter is counted, never propagated. */
  #report(missionId: string, err: unknown): void {
    try {
      this.#deps.onError(missionId, err);
    } catch {
      this.#failures += 1;
    }
  }

  /** Reports a step's error and keeps its message in `facts` for `tick_failed`. */
  #fail(missionId: string, err: unknown, facts: BlockedFacts): void {
    this.#report(missionId, err);
    facts.failed = failedMessage(err);
  }

  /** `#blocked.observe`, with a throw reported rather than propagated. */
  #observe(mission: Mission, charter: MissionCharter, facts: BlockedFacts): void {
    try {
      this.#blocked.observe(mission, charter, facts);
    } catch (err) {
      this.#report(mission.id, err);
    }
  }

  async #tickMission(
    mission: Mission,
    enabled: boolean,
    constitution: Constitution,
    signal: AbortSignal,
  ): Promise<Settled | null> {
    const { store } = this.#deps;
    if (!enabled) {
      // The tick's list is a snapshot; the row may have moved (an owner pause) since.
      if (signal.aborted || store.getMission(mission.id)?.state !== 'active') return null;
      this.#deps.machine.transition(
        mission.id,
        {
          state: 'paused',
          pausedReason: { code: MISSIONS_DISABLED, message: 'missions are disabled' },
        },
        'system',
      );
      return { outcome: 'paused_disabled' };
    }
    const checked = await this.#deps.charters.revalidate(mission.id, constitution);
    // Past `tickTimeoutMs` the tick was given up on: no write phase below runs (`#bounded`).
    if (signal.aborted) return null;
    if (!checked.ok) {
      if (checked.code === 'mission_not_found') return { outcome: 'error', code: checked.code };
      return { outcome: checked.code === 'stale' ? 'stale' : 'paused_charter' };
    }
    const current = store.getMission(mission.id);
    if (current === null || current.state !== 'active') return null;
    // The charter was validated against one file; act on it only while the row still carries that file.
    if (current.charterSha256 !== checked.charterSha256) return { outcome: 'stale' };
    if (this.#endIfPast(current, checked.charter)) return { outcome: 'ended' };
    const refusal = await this.#actingRefusal(current, checked.charter);
    if (signal.aborted) return null;
    if (refusal !== null) {
      this.#blocked.refused(current, refusal.code);
      // Same pattern as `allowYolo` turned off: pause as the system, with the reason on the row and
      // in the `state_changed` event; the paused mission owes the owner a report (`#planFinal`).
      this.#deps.machine.transition(
        mission.id,
        { state: 'paused', pausedReason: { code: 'charter_invalid', message: refusal.message } },
        'system',
        { reasons: [refusal.code] },
      );
      return { outcome: 'paused_charter', code: refusal.code };
    }
    await this.#think(current);
    if (signal.aborted) return null;
    let outcome: TickOutcome = 'idle';
    const facts: BlockedFacts = { yolo: yoloActive(current.mode, constitution) };
    if (current.level === 0) {
      this.#shadow.run(current, checked.charter);
      outcome = 'shadow';
    } else if (this.#deps.act !== undefined) {
      try {
        // The next version is decided before the bridge runs (a failure here never skips the bridge).
        try {
          await this.#deps.versions?.advance(current, checked.charter);
          // An abandoned run (`#bounded`) or a lost lock goes no further: no plan, no Think turn.
          if (this.#stopped(signal)) return null;
          // A locked version with no plan items gets its plan before the bridge adopts anything.
          await this.#deps.planner?.ensure(current, checked.charter);
        } catch (err) {
          this.#fail(mission.id, err, facts);
        }
        // `act.run` takes no signal: check before calling it, and again before the writes after it. A
        // Think turn may have run with the lock given back: an owner pause or stop in that time ends it.
        if (this.#gone(mission.id, signal, checked.charterSha256)) return null;
        const ran = await this.#deps.act.run(current, checked.charter);
        if (this.#stopped(signal)) return null;
        this.#deps.versions?.markStarted(current, ran);
        facts.budget = ran.budgetRefused === undefined ? {} : { refused: ran.budgetRefused };
        facts.start = ran.startBlocked;
        // Verified commits land (level 2+), then a finished version is achieved. Neither failure
        // stops the tick: both are retried on the next one.
        try {
          const goal = await this.#deps.goalApprover?.approveParked(current);
          if (goal !== undefined) facts.goal = goal;
          const land = await this.#deps.lander?.landVerified(current);
          if (land !== undefined) facts.land = land;
          // A start that waited on an earlier item's unmerged commit was decided before this merge: start again
          // once, so the dependent begins in the tick its predecessor lands (`landing-wait.test.ts`). The claims
          // are idempotent, so nothing starts twice.
          if (
            land?.landedNow === true &&
            ran.startBlocked?.code === 'waiting_earlier_item' &&
            !this.#gone(mission.id, signal, checked.charterSha256)
          ) {
            const again = await this.#deps.act.run(current, checked.charter);
            if (this.#stopped(signal)) return null;
            this.#deps.versions?.markStarted(current, again);
            facts.budget =
              again.budgetRefused === undefined ? {} : { refused: again.budgetRefused };
            facts.start = again.startBlocked;
          }
          if (this.#gone(mission.id, signal, checked.charterSha256)) return null;
          const achieve = await this.#deps.versions?.achieveIfDone?.(current);
          if (achieve !== undefined) facts.achieve = achieve;
        } catch (err) {
          this.#fail(mission.id, err, facts);
        }
        // A landing or an achieve can end after the lock was lost or the owner moved the mission.
        if (this.#gone(mission.id, signal, checked.charterSha256)) return null;
        outcome = 'acted';
        this.#observe(current, checked.charter, facts);
      } catch (err) {
        // The mission stays active: the next tick retries, and the bridge's claims are idempotent.
        outcome = 'error';
        // `act.run` itself threw: no observe ran, so a repeated failure is shown here (`tick_failed`).
        const failedFacts: BlockedFacts = {};
        this.#fail(mission.id, err, failedFacts);
        this.#observe(current, checked.charter, failedFacts);
      }
    }
    // Not `#gone`: `#blocked.observe` may have paused the mission itself, and that pause is reported.
    if (this.#stopped(signal)) return null;
    await this.#tell(current, checked.charter);
    return { outcome };
  }

  /** True when this tick must write nothing more: it timed out, or the caller lost its lock. */
  #stopped(signal: AbortSignal): boolean {
    return signal.aborted || this.#deps.tickLock?.lost() === true;
  }

  /**
   * `#stopped`, or the row moved while a slow call ran without the lock: no longer `active` (a pause
   * or stop), or its charter changed (a save), so the charter this tick read is stale. Pinned by
   * `tick-lock-yield.test.ts`.
   */
  #gone(missionId: string, signal: AbortSignal, charterSha256: string): boolean {
    if (this.#stopped(signal)) return true;
    const row = this.#deps.store.getMission(missionId);
    return row?.state !== 'active' || row.charterSha256 !== charterSha256;
  }

  /**
   * What stops a level 1+ mission from acting this tick: its posture (`posture_*`) or a coding agent
   * no registered runner has (`coding_agent_unknown`). A throwing port is `posture_unknown`.
   * Level 0 executes nothing and is never refused here. Pinned by `mission-posture.test.ts` and
   * `mission-coding-agent.test.ts`.
   */
  async #actingRefusal(
    mission: Mission,
    charter: MissionCharter,
  ): Promise<{ code: string; message: string } | null> {
    if (mission.level < 1) return null;
    const { posture, codingAgents } = this.#deps;
    let result: PostureResult;
    if (posture === undefined) result = { ok: false, code: 'posture_unchecked' };
    else {
      try {
        result = await posture(mission, charter);
      } catch {
        result = { ok: false, code: 'posture_unknown' };
      }
    }
    if (!result.ok) {
      return {
        code: result.code,
        message: `${result.code}: a level ${mission.level} mission acts only inside a sandbox`,
      };
    }
    if (codingAgents !== undefined) {
      const agent = resolveMissionCodingAgent(charter, codingAgents);
      if (!agent.ok) {
        return {
          code: agent.code,
          message: `${agent.code}: the "${agent.name}" runner is no longer registered`,
        };
      }
    }
    return null;
  }

  /** Think intake for one mission. A failure is reported and never fails the tick. */
  async #think(mission: Mission): Promise<void> {
    const { think, store, audit } = this.#deps;
    if (think === undefined) return;
    try {
      if (!(await think.available())) return;
      briefIntake(mission.id, { briefs: think.briefs, audit, events: store });
      featureDiscovery(mission.id, { ideas: think.ideas, store, events: store, audit });
    } catch (err) {
      this.#report(mission.id, err);
    }
  }

  /**
   * Ends a mission whose `stop.ends_on` day has passed: `ended` as `system`, stop code
   * `stop_condition`, through the machine. `ends_on` itself is still a live day. Returns true when
   * it moved the mission.
   */
  #endIfPast(mission: Mission, charter: Pick<MissionCharter, 'stop' | 'cadence'>): boolean {
    const today = charterToday(
      charter,
      (this.#deps.now ?? (() => new Date()))(),
      (this.#deps.timeZone ?? hostTimeZone)(),
    );
    const endsOn = charter.stop.ends_on;
    if (today <= endsOn) return false;
    const row = this.#deps.store.getMission(mission.id);
    if (row?.state !== 'active' && row?.state !== 'paused') return false;
    this.#deps.machine.transition(
      mission.id,
      {
        state: 'ended',
        stopReason: { code: 'stop_condition', message: `stop.ends_on ${endsOn} has passed` },
      },
      'system',
      { ends_on: endsOn },
    );
    return true;
  }

  /** Paused missions are not checked or ticked, but their end date still ends them. */
  async #endPausedExpired(result: TickResult): Promise<void> {
    const { store, charters } = this.#deps;
    if (charters.load === undefined) return;
    for (const listed of store.listMissions({ state: 'paused' })) {
      try {
        const charter = await charters.load(listed.id);
        if (charter === null) continue;
        const mission = store.getMission(listed.id);
        if (mission?.state === 'paused' && this.#endIfPast(mission, charter)) {
          result.missions.push({ id: mission.id, outcome: 'ended' });
        }
      } catch (err) {
        this.#report(listed.id, err);
      }
    }
  }

  /**
   * A mission whose checks keep losing to saves is not being checked: each stale tick leaves an
   * `fyi` (`stale_tick`), and after `MAX_STALE_TICKS` in a row it is paused as `charter_invalid`
   * so a stream of harmless saves cannot dodge a pause the checks would have made.
   */
  #trackStale(missionId: string, outcome: TickOutcome): TickOutcome {
    if (outcome !== 'stale') {
      this.#staleTicks.delete(missionId);
      return outcome;
    }
    const count = (this.#staleTicks.get(missionId) ?? 0) + 1;
    this.#deps.audit.append({
      missionId,
      kind: 'fyi',
      actor: 'system',
      payload: { reason: 'stale_tick', consecutive: count },
    });
    if (count < MAX_STALE_TICKS) {
      this.#staleTicks.set(missionId, count);
      return outcome;
    }
    this.#staleTicks.delete(missionId);
    if (this.#deps.store.getMission(missionId)?.state !== 'active') return outcome;
    this.#deps.machine.transition(
      missionId,
      {
        state: 'paused',
        pausedReason: {
          code: 'charter_invalid',
          message: `the charter changed during ${MAX_STALE_TICKS} consecutive checks; it was not validated`,
        },
      },
      'system',
      { reasons: ['stale_ticks'] },
    );
    return 'paused_charter';
  }
}
