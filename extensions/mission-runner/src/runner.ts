import type { BacklogItem, Constitution, Mission, MissionStoreNoUpdate } from '@ethosagent/types';
import { type MissionGoalPort, ShadowBridge } from './act/bridge';
import type { MissionCharterService } from './charter-service';
import type { MissionStateMachine } from './state-machine';
import type { MissionAudit } from './tell/audit';

type RunnerStore = Pick<
  MissionStoreNoUpdate,
  'getMission' | 'listMissions' | 'listBacklog' | 'hasEvent' | 'getEvent'
>;

export interface MissionRunnerDeps {
  store: RunnerStore;
  /** The single owner of mission state; the runner never writes a mission row itself. */
  machine: Pick<MissionStateMachine, 'transition'>;
  /** The single writer of events; the runner never appends to the store itself. */
  audit: Pick<MissionAudit, 'append'>;
  /** `revalidate` is the load-time charter check the tick runs for each active mission. */
  charters: Pick<MissionCharterService, 'revalidate'>;
  /** Read once per tick, so the kill switch takes effect at the next tick. */
  constitution: () => Promise<Constitution>;
  goals: MissionGoalPort;
  estimateUsd: (item: BacklogItem) => number;
  /** Where a mission's failure in a tick is reported; the other missions still run. Should not throw; if it does, the tick counts it in `onErrorFailures` and goes on. */
  onError: (missionId: string, err: unknown) => void;
}

export type TickOutcome =
  | 'paused_disabled'
  | 'paused_charter'
  | 'shadow'
  | 'idle'
  | 'stale'
  | 'error';
export interface TickResult {
  enabled: boolean;
  /** How many times `onError` itself threw during this tick. */
  onErrorFailures: number;
  missions: Array<{ id: string; outcome: TickOutcome }>;
}

export const MISSIONS_DISABLED = 'missions_disabled';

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
 * - at level 0 runs the shadow bridge, which executes nothing. Levels 1 and up do nothing yet (P2).
 * - isolates missions: one that throws is reported to `onError`, gets outcome `error`, and the rest run;
 *   an `onError` that itself throws is counted in `onErrorFailures` and cannot abort the tick
 *   (`state-machine-hardening.test.ts`, S-F).
 * - the kill-switch pass re-reads each row and skips a mission that is no longer `active` (an owner
 *   pause that landed mid-tick is never relabelled); the machine refuses a weaker pause code anyway.
 * - one tick at a time per runner: a `tick()` while one is in flight returns that promise.
 * Limitation: the in-flight guard is per runner instance. Two processes, or two runners on one db,
 * can still overlap; exclusion across them (a lock or one designated ticker) is Task 1.7's job.
 */
export class MissionRunner {
  private readonly shadow: ShadowBridge;
  private inflight: Promise<TickResult> | null = null;
  private failures = 0;

  /** How many times `onError` itself threw, over the runner's life; each tick also reports its own count. */
  get onErrorFailures(): number {
    return this.failures;
  }

  constructor(private readonly deps: MissionRunnerDeps) {
    this.shadow = new ShadowBridge({
      store: deps.store,
      audit: deps.audit,
      estimateUsd: deps.estimateUsd,
    });
  }

  tick(): Promise<TickResult> {
    if (this.inflight !== null) return this.inflight;
    const run = this.run().finally(() => {
      this.inflight = null;
    });
    this.inflight = run;
    return run;
  }

  private async run(): Promise<TickResult> {
    const { store } = this.deps;
    const constitution = await this.deps.constitution();
    const enabled = constitution.missions?.enabled === true;
    const failuresBefore = this.failures;
    const result: TickResult = { enabled, onErrorFailures: 0, missions: [] };
    if (enabled) this.resumeDisabled();
    for (const mission of store.listMissions({ state: 'active' })) {
      try {
        const outcome = await this.tickMission(mission, enabled, constitution);
        if (outcome !== null) result.missions.push({ id: mission.id, outcome });
      } catch (err) {
        this.report(mission.id, err);
        result.missions.push({ id: mission.id, outcome: 'error' });
      }
    }
    result.onErrorFailures = this.failures - failuresBefore;
    return result;
  }

  /** Resumes missions the kill switch paused; anything else paused stays paused. */
  private resumeDisabled(): void {
    for (const mission of this.deps.store.listMissions({ state: 'paused' })) {
      if (mission.pausedReasonCode !== MISSIONS_DISABLED) continue;
      try {
        const current = this.deps.store.getMission(mission.id);
        if (current?.state !== 'paused' || current.pausedReasonCode !== MISSIONS_DISABLED) continue;
        // The machine records `resumed_from` itself.
        this.deps.machine.transition(mission.id, { state: 'active' }, 'system');
      } catch (err) {
        this.report(mission.id, err);
      }
    }
  }

  /** Calls `onError`; a throwing reporter is counted, never propagated. */
  private report(missionId: string, err: unknown): void {
    try {
      this.deps.onError(missionId, err);
    } catch {
      this.failures += 1;
    }
  }

  private async tickMission(
    mission: Mission,
    enabled: boolean,
    constitution: Constitution,
  ): Promise<TickOutcome | null> {
    const { store } = this.deps;
    if (!enabled) {
      // The tick's list is a snapshot; the row may have moved (an owner pause) since.
      if (store.getMission(mission.id)?.state !== 'active') return null;
      this.deps.machine.transition(
        mission.id,
        {
          state: 'paused',
          pausedReason: { code: MISSIONS_DISABLED, message: 'missions are disabled' },
        },
        'system',
      );
      return 'paused_disabled';
    }
    const checked = await this.deps.charters.revalidate(mission.id, constitution);
    if (!checked.ok) return checked.code === 'stale' ? 'stale' : 'paused_charter';
    const current = store.getMission(mission.id);
    if (current === null || current.state !== 'active') return null;
    // The charter was validated against one file; act on it only while the row still carries that file.
    if (current.charterSha256 !== checked.charterSha256) return 'stale';
    if (current.level === 0) {
      this.shadow.run(current, checked.charter);
      return 'shadow';
    }
    return 'idle';
  }
}
