import { createHash } from 'node:crypto';
import { loadConstitution } from '@ethosagent/constitution';
import {
  createMissionAuditView,
  createMissionStateMachine,
  createMissionStoreView,
  isOwnerActor,
  MissionAudit,
  type MissionBriefPort,
  type MissionChange,
  MissionCharterService,
  type MissionGoalPort,
  MissionRunner,
  type MissionStateMachine,
  type PreflightProbes,
  parseCharter,
  type RevalidateResult,
  type SaveCharterInput,
  type SaveCharterResult,
  type TickResult,
} from '@ethosagent/mission-runner';
import { missionsDbPath, SQLiteMissionStore } from '@ethosagent/mission-store';
import type {
  BacklogItem,
  Constitution,
  CreateGoalInput,
  Logger,
  Mission,
  MissionActor,
  MissionStoreNoUpdate,
  Storage,
} from '@ethosagent/types';
import type { DisposerStack } from './disposer-stack';
import type { LazyInitiativeStore } from './initiatives';
import { tryAcquireMissionTickLock } from './mission-tick-lock';

/** Default cost estimate for one backlog item until the cost model lands (Task 4.x). */
const DEFAULT_ESTIMATE_USD = 1;

export interface ComposeMissionsDeps {
  storage: Storage;
  dataDir: string;
  log: Logger;
  personalities: { get(id: string): { id: string } | undefined };
  /** Think's ledger. Only `store` (link write, briefs) and `missionLinks` (link read) are used. */
  initiatives: Pick<LazyInitiativeStore, 'store' | 'missionLinks' | 'ready'>;
  /** Act's goal ledger (`GoalStore.create` satisfies it). */
  goalStore: { create(input: CreateGoalInput): { id: string } };
  disposers: DisposerStack;
  /**
   * Environment probes. A save and a tick call only `personalityExists` (`environment: false`);
   * the rest belong to the "Check setup" surfaces (Task 1.9) and reject until they are supplied.
   */
  probes?: Partial<PreflightProbes>;
  defaultSandboxProvider?: () => Promise<string | undefined>;
  estimateUsd?: (item: BacklogItem) => number;
  /** How long a write path (save, revalidate, transition) waits for the mission write lock. Default 15 s. */
  writeLockWaitMs?: number;
}

export interface LinkSummary {
  linked: string[];
  unlinked: string[];
  /** Initiatives left alone: linked to another mission, or not in the ledger. */
  refused: Array<{
    initiativeId: string;
    code: 'initiative_linked_elsewhere' | 'initiative_unknown';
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
  | { skipped: 'disabled' | 'locked' | 'disposed'; result?: undefined }
  | { skipped?: undefined; result: TickResult };

/**
 * What surfaces (Tasks 1.9+) get: the consumer view (no row update, no `appendEvent`, no `close`:
 * the composition root owns closing the store) and the single audit writer. Never the machine: a
 * state change goes through `transition`, which holds the mission write lock.
 */
export interface MissionsParts {
  view: MissionStoreNoUpdate;
  audit: MissionAudit;
}

export interface MissionsRuntime {
  /** One tick under the cross-process lock; nothing opens while `missions.enabled` is absent and no ledger exists. */
  tick(): Promise<MissionsTickReport>;
  /** The only charter write path; reconciles initiative links after the charter commits. */
  save(input: MissionsSaveInput): Promise<MissionsSaveResult>;
  /** The load-time charter check; reconciles links when it passes. */
  revalidate(missionId: string, snapshot?: Constitution): Promise<RevalidateResult>;
  /** Opens the ledger on first use. */
  open(): Promise<MissionsParts>;
  /**
   * The only state-change path for surfaces (pause, resume, stop, activate): `MissionStateMachine.transition`
   * under the mission write lock. `null` when the lock stayed busy (another process is ticking or saving).
   */
  transition(
    missionId: string,
    change: MissionChange,
    actor: MissionActor,
    extra?: Record<string, unknown>,
  ): Promise<Mission | null>;
  /** The ports bound to the initiative and goal stores. */
  ports: { briefs: MissionBriefPort; goals: MissionGoalPort };
  dispose(): void;
}

const BUSY = {
  ok: false,
  code: 'missions_busy',
  message: 'another process is writing missions; try again',
} as const;

const sha256 = (text: string): string => createHash('sha256').update(text).digest('hex');

/** The constitution as the missions engine reads it; a malformed file means missions off (safe mode). */
export async function readMissionsConstitution(
  storage: Storage,
  dataDir: string,
): Promise<Constitution> {
  const load = await loadConstitution(storage, dataDir);
  return load.status === 'malformed' ? { missions: { enabled: false } } : load.constitution;
}

const unwired = (name: string) => async (): Promise<never> => {
  throw new Error(`environment_probe_unwired: ${name} is wired with the setup check (Task 1.9)`);
};

/**
 * Missions composition root (plan missions Task 1.7). Lazy: nothing opens until a tick finds
 * `missions.enabled` or an existing `missions.db`, or a save runs (`compose-missions.test.ts`,
 * "is inert ...").
 * - ONE `MissionStateMachine` for the runner and the charter service; the raw store goes to
 *   `createMissionStateMachine` alone, everyone else gets `createMissionStoreView` (pinned by
 *   "builds one MissionStateMachine ...", `single-owner.test.ts`). The charter port goes only to the service.
 * - The constitution is read from disk on every tick, never cached ("reads the constitution fresh").
 * - A tick holds `missions.tick.lock` (`mission-tick-lock.ts`); a contended tick returns `locked`
 *   ("two runners on one db ..."). Limitation: advisory, one machine.
 * - `onError` goes to `log.warn` ("binds onError to the logger").
 * - Initiative links follow the charter: `save` reconciles after the charter commits, `revalidate`
 *   and the first tick of a process reconcile again. Linking is never driven from the initiative side.
 *   A save that would take an initiative another mission holds is refused (`initiative_linked_elsewhere`)
 *   before anything is written, unless an owner passes `confirmLinkElsewhere`. A stopped or ended mission
 *   releases every link (`transition`, and the first tick of a process for stops made elsewhere).
 *   Limitation: an initiative that is not in the ledger is
 *   skipped (`initiative_unknown`) and linked on a later reconcile once it exists.
 */
export function composeMissions(deps: ComposeMissionsDeps): MissionsRuntime {
  const { storage, dataDir, log, initiatives } = deps;
  const readConstitution = () => readMissionsConstitution(storage, dataDir);
  const dbPath = missionsDbPath(dataDir);
  let disposed = false;

  interface Built extends MissionsParts {
    machine: MissionStateMachine;
    runner: MissionRunner;
    charters: MissionCharterService;
    close(): void;
  }
  let built: Built | undefined;
  let startupDone = false;

  const goals: MissionGoalPort = {
    create: async (input) => {
      const mission = build().view.getMission(input.missionId);
      if (mission === null) throw new Error(`mission_not_found: ${input.missionId}`);
      const goal = deps.goalStore.create({
        userId: `mission:${mission.id}`,
        personalityId: mission.personalityId,
        origin: input.origin,
        title: input.title,
        goalText: input.bodyMd,
      });
      return { id: goal.id };
    },
  };

  const build = (): Built => {
    if (built) return built;
    const store = new SQLiteMissionStore(dbPath);
    // The root owns closing the store (`built.close`); consumers get a view without `close`, and
    // only the audit gets `appendEvent` (through the same handle as the machine, so events join
    // the machine's transaction).
    const view = createMissionStoreView(store);
    const audit = new MissionAudit(createMissionAuditView(store));
    const { machine, charterPort } = createMissionStateMachine({ store, audit });
    const probes: PreflightProbes = {
      personalityExists: async (id) => deps.personalities.get(id) !== undefined,
      llmKeyPresent: unwired('llmKeyPresent'),
      hasCrossFamilyJudge: unwired('hasCrossFamilyJudge'),
      dockerRunning: unwired('dockerRunning'),
      portFree: unwired('portFree'),
      ...deps.probes,
    };
    const service = new MissionCharterService({
      storage,
      dataDir,
      store: view,
      audit,
      machine,
      charterPort,
      constitution: readConstitution,
      probes,
      defaultSandboxProvider: deps.defaultSandboxProvider ?? (async () => undefined),
    });
    const runner = new MissionRunner({
      store: view,
      machine,
      audit,
      charters: { revalidate: (id, snapshot) => revalidateHeld(id, snapshot) },
      constitution: readConstitution,
      goals,
      estimateUsd: deps.estimateUsd ?? (() => DEFAULT_ESTIMATE_USD),
      onError: (missionId, err) =>
        log.warn(`mission ${missionId}: ${err instanceof Error ? err.message : String(err)}`),
    });
    built = { view, machine, audit, runner, charters: service, close: () => store.close() };
    deps.disposers.push('mission store', () => built?.close());
    return built;
  };

  /** Links every initiative the charter lists and unlinks the rest this mission holds; one `fyi` per change. */
  async function reconcile(
    missionId: string,
    listed: readonly string[],
    actor: MissionActor,
    confirm: boolean,
  ): Promise<LinkSummary> {
    const summary: LinkSummary = { linked: [], unlinked: [], refused: [] };
    if (!(await initiatives.ready())) {
      // No ledger: nothing to link, and opening it here would create it.
      for (const initiativeId of listed)
        summary.refused.push({ initiativeId, code: 'initiative_unknown' });
      return summary;
    }
    const { audit } = build();
    const note = (target: string, payload: Record<string, unknown>) =>
      audit.append({
        missionId: target,
        kind: 'fyi',
        actor,
        payload: { initiative_link: true, ...payload },
      });
    const want = new Set(listed);
    for (const initiativeId of want) {
      const owner = initiatives.missionLinks.linkOf(initiativeId);
      if (owner === missionId) continue;
      if (initiatives.store.getInitiative(initiativeId) === null) {
        summary.refused.push({ initiativeId, code: 'initiative_unknown' });
        continue;
      }
      if (owner !== null && !confirm) {
        summary.refused.push({ initiativeId, code: 'initiative_linked_elsewhere' });
        continue;
      }
      // Event first, then the link: a crash between them is healed by the next reconcile.
      note(missionId, {
        change: 'linked',
        initiative_id: initiativeId,
        ...(owner ? { from_mission: owner } : {}),
      });
      if (owner !== null && build().view.getMission(owner) !== null) {
        note(owner, { change: 'unlinked', initiative_id: initiativeId, to_mission: missionId });
      }
      initiatives.store.setMissionLink(initiativeId, missionId);
      summary.linked.push(initiativeId);
    }
    for (const initiativeId of initiatives.missionLinks.linkedTo(missionId)) {
      if (want.has(initiativeId)) continue;
      note(missionId, { change: 'unlinked', initiative_id: initiativeId });
      initiatives.store.setMissionLink(initiativeId, null);
      summary.unlinked.push(initiativeId);
    }
    return summary;
  }

  const reconcileQuietly = async (missionId: string, listed: readonly string[]): Promise<void> => {
    try {
      await reconcile(missionId, listed, 'system', false);
    } catch (err) {
      log.warn(
        `mission ${missionId}: link reconcile failed: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  };

  /** Runs `fn` holding the mission write lock; `null` when the lock stayed busy for `writeLockWaitMs`. */
  async function withWriteLock<T>(fn: () => Promise<T>): Promise<T | null> {
    const release = await tryAcquireMissionTickLock(dataDir, deps.writeLockWaitMs ?? 15_000);
    if (release === null) return null;
    try {
      return await fn();
    } finally {
      release();
    }
  }

  /** `revalidate` for a caller that already holds the lock (the tick). */
  async function revalidateHeld(
    missionId: string,
    snapshot?: Constitution,
  ): Promise<RevalidateResult> {
    const result = await build().charters.revalidate(missionId, snapshot);
    if (result.ok) await reconcileQuietly(missionId, result.charter.initiatives ?? []);
    return result;
  }

  /** The first tick of a process: heal links from every live mission's saved charter. */
  async function startupReconcile(): Promise<void> {
    const { view } = build();
    for (const mission of view.listMissions()) {
      if (mission.state === 'stopped' || mission.state === 'ended') {
        // Healed here when another process stopped it: a terminal mission links nothing.
        await reconcileQuietly(mission.id, []);
        continue;
      }
      const text = await storage.read(mission.charterPath);
      // Only a charter the service saved (the row's SHA-256) may drive links.
      if (text === null || sha256(text) !== mission.charterSha256) continue;
      const parsed = parseCharter(text);
      if (parsed.ok) await reconcileQuietly(mission.id, parsed.charter.initiatives ?? []);
    }
  }

  const runtime: MissionsRuntime = {
    async tick() {
      if (disposed) return { skipped: 'disposed' };
      const enabled = (await readConstitution()).missions?.enabled === true;
      // Disabled with no ledger: nothing to pause, so open nothing and take no lock.
      if (!enabled && !built && !(await storage.exists(dbPath))) return { skipped: 'disabled' };
      const release = await tryAcquireMissionTickLock(dataDir);
      if (release === null) return { skipped: 'locked' };
      try {
        const parts = build();
        if (!startupDone && enabled) {
          startupDone = true;
          await startupReconcile();
        }
        return { result: await parts.runner.tick() };
      } finally {
        release();
      }
    },

    async save(input) {
      const done = await withWriteLock(() => saveHeld(input));
      return done ?? BUSY;
    },

    async revalidate(missionId, snapshot) {
      return (
        (await withWriteLock(() => revalidateHeld(missionId, snapshot))) ?? {
          ok: false,
          code: 'missions_busy',
          message: BUSY.message,
        }
      );
    },

    async transition(missionId, change, actor, extra) {
      // Throws on an illegal move, like the machine; `null` means the lock was busy.
      return withWriteLock(async () => {
        const moved = build().machine.transition(missionId, change, actor, extra);
        // A stopped or ended mission holds no initiative: release its links, one `fyi` each.
        if (moved.state === 'stopped' || moved.state === 'ended') {
          await reconcileQuietly(missionId, []);
        }
        return moved;
      });
    },

    open: async () => {
      const { view, audit } = build();
      return { view, audit };
    },
    ports: {
      briefs: {
        listBriefsForMission: (missionId) => initiatives.store.listBriefsForMission(missionId),
      },
      goals,
    },
    dispose() {
      disposed = true;
    },
  };
  deps.disposers.push('mission runtime', () => runtime.dispose());
  return runtime;

  async function saveHeld(input: MissionsSaveInput): Promise<MissionsSaveResult> {
    const parsed = parseCharter(input.yaml);
    const confirm = input.confirmLinkElsewhere === true && isOwnerActor(input.actor);
    if (parsed.ok && (await initiatives.ready())) {
      const taken = (parsed.charter.initiatives ?? []).filter((id) => {
        const owner = initiatives.missionLinks.linkOf(id);
        return owner !== null && owner !== parsed.charter.id;
      });
      if (taken.length > 0 && !confirm) {
        return {
          ok: false,
          code: 'initiative_linked_elsewhere',
          message: `${taken.join(', ')} already linked to another mission; the owner must confirm`,
        };
      }
    }
    const saved = await build().charters.save(input);
    if (!saved.ok) return saved;
    const listed = parsed.ok ? (parsed.charter.initiatives ?? []) : [];
    try {
      const links = await reconcile(saved.mission.id, listed, input.actor.id, confirm);
      return { ...saved, links };
    } catch (err) {
      // The charter is committed; the next revalidate or startup reconcile completes the links.
      log.warn(
        `mission ${saved.mission.id}: link reconcile failed: ${err instanceof Error ? err.message : String(err)}`,
      );
      return { ...saved, links: { linked: [], unlinked: [], refused: [] } };
    }
  }
}
