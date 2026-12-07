import { loadConstitution } from '@ethosagent/constitution';
import { parseInitiativeFile } from '@ethosagent/initiative-runner';
import {
  type CodingAgentRegistry,
  createMissionAuditView,
  createMissionPosture,
  createMissionStateMachine,
  createMissionStoreView,
  isOwnerActor,
  MissionAudit,
  type MissionBriefPort,
  type MissionChange,
  MissionCharterService,
  type MissionGoalPort,
  type MissionIdeaPort,
  type MissionNotify,
  type MissionPosturePorts,
  MissionReporter,
  type MissionReportTurnPort,
  MissionRunner,
  type MissionStateMachine,
  type PreflightProbes,
  parseCharter,
  type ReportLock,
  type RevalidateResult,
  resolveMissionCodingAgent,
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
  MissionStore,
  MissionStoreNoUpdate,
  Storage,
} from '@ethosagent/types';
import type { DisposerStack } from './disposer-stack';
import type { LazyInitiativeStore } from './initiatives';
import { tryAcquireMissionWriteLock } from './mission-write-lock';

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
  estimateUsd?: (item: BacklogItem) => number;
  /**
   * Tell: the report turn (`createMissionReportTurn`). Absent means no reports are composed. The
   * send is bound later, with `MissionsRuntime.setNotify`: until then a mission whose
   * `delivery.owner_channel` names a chat reports nothing and tries again at the next tick, while
   * `local` reports are stored at once.
   */
  reportTurn?: MissionReportTurnPort;
  /**
   * True when `chatId` is `platform`'s configured owner DM (`channel_filter.<platform>.ownerUserId`;
   * build-agent-loop.ts binds `outbox.ownerTarget`). Absent: only `local` reports run `private`; an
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
   * The owner adopts or rejects one proposed backlog item (`MissionStateMachine.decideIdea`: one
   * `decision` event and the item's new state in one transaction), under the write lock. `null`
   * when the lock stayed busy. Throws like the machine (`owner_required`, `illegal_transition`,
   * `backlog_item_not_found`) and `missions_disabled` / `missions_disposed`.
   */
  decideIdea(
    missionId: string,
    itemId: string,
    decision: 'adopt' | 'reject',
    actor: MissionActor,
    reason?: string,
  ): Promise<BacklogItem | null>;
  /** The ports bound to the initiative and goal stores. */
  ports: { briefs: MissionBriefPort; goals: MissionGoalPort; ideas: MissionIdeaPort };
  /** Refuses every entry point from now on, waits for the ones in flight, then closes the store. Idempotent. */
  dispose(): Promise<void>;
}

const failed = (code: string, message: string) => ({ ok: false, code, message }) as const;
const DISABLED = failed('missions_disabled', 'missions are disabled and no ledger exists');
const DISPOSED = failed('missions_disposed', 'the missions runtime was disposed');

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

/** A read view with nothing in it: what `open()` returns while missions are off and no ledger exists. */
const EMPTY_VIEW: MissionsReadView = {
  getMission: () => null,
  listMissions: () => [],
  getVersion: () => null,
  listVersions: () => [],
  listMilestones: () => [],
  listBacklog: () => [],
  listActions: () => [],
  listEvents: () => [],
  getEvent: () => null,
  hasEvent: () => false,
  lineage: () => [],
  listWakeups: () => [],
  listReservations: () => [],
  listReports: () => [],
};

/** The explicit read projection: every method delegated by name, so no writer can ride along. */
function readView(view: MissionsReadView): MissionsReadView {
  return {
    getMission: (id) => view.getMission(id),
    listMissions: (f) => view.listMissions(f),
    getVersion: (m, v) => view.getVersion(m, v),
    listVersions: (m) => view.listVersions(m),
    listMilestones: (m, v) => view.listMilestones(m, v),
    listBacklog: (m, s) => view.listBacklog(m, s),
    listActions: (m) => view.listActions(m),
    listEvents: (m, o) => view.listEvents(m, o),
    getEvent: (id) => view.getEvent(id),
    hasEvent: (m, k, r) => view.hasEvent(m, k, r),
    lineage: (id) => view.lineage(id),
    listWakeups: (m, s) => view.listWakeups(m, s),
    listReservations: (m, d) => view.listReservations(m, d),
    listReports: (m, k) => view.listReports(m, k),
  };
}

/**
 * Missions composition root (plan missions Task 1.7). Lazy: nothing opens until a tick finds
 * `missions.enabled` or an existing `missions.db`, or a save runs with missions enabled or a ledger
 * present. While missions are off and no ledger exists, `save`, `revalidate`, `transition` and
 * `open` build nothing and create neither the db nor the lock file (`compose-missions.test.ts`,
 * "is inert ...").
 * - ONE `MissionStateMachine` for the runner and the charter service; the raw store goes to
 *   `createMissionStateMachine` alone, everyone else gets `createMissionStoreView` and the audit gets
 *   `createMissionAuditView` (pinned by "builds one MissionStateMachine ...", `single-owner.test.ts`).
 *   The charter port goes only to the service.
 * - Lifecycle: ONE disposer is registered at compose time, before anything can be built. It marks the
 *   runtime disposed, waits for every in-flight tick and write, then closes the store; every entry
 *   point refuses afterwards ("dispose refuses new work ...").
 * - The constitution is read from disk on every tick, never cached ("reads the constitution fresh").
 * - A tick and every other write hold `missions.write.lock` (`mission-write-lock.ts`); a contended
 *   tick returns `locked` with the holder pid and is logged ("two runners on one db ...", "a busy lock
 *   names the holder"). Limitation: advisory, one machine.
 * - `onError` goes to `log.warn` ("binds onError to the logger").
 * - Initiative links follow the charter: `save` reconciles after the charter commits and a passing
 *   `revalidate` (which the tick runs for each ACTIVE mission) reconciles again. A paused mission
 *   keeps the links it had and is reconciled by the first `revalidate` after it resumes. Linking is
 *   never driven from the initiative side. A save that would take an initiative another LIVE
 *   mission holds is refused (`initiative_linked_elsewhere`) before anything is written, unless an
 *   owner passes `confirmLinkElsewhere`; a holder that is stopped, ended or missing counts as
 *   unlinked. A stopped or ended mission releases every link inside its locked `transition`, one
 *   `fyi` each. Limitation: a crash between the machine's commit and that release leaves the links
 *   until the initiative is next claimed (the check above treats them as free); an initiative that
 *   is not in the ledger is skipped (`initiative_unknown`) and linked on a later reconcile once it
 *   exists. An initiative of another personality than the mission's is refused
 *   (`initiative_wrong_personality`, `reconcile`) and an existing such link feeds Think nothing
 *   (`ownLinkedInitiatives`). `setMissionLink` is called from this file only (`compose-missions-links.test.ts`, "N6").
 */
export function composeMissions(deps: ComposeMissionsDeps): MissionsRuntime {
  const { storage, dataDir, log, initiatives } = deps;
  const readConstitution = () => readMissionsConstitution(storage, dataDir);
  const dbPath = missionsDbPath(dataDir);
  let disposed = false;
  let disposal: Promise<void> | undefined;
  /** Aborted by `dispose`: cancels report turns that run outside the write lock. */
  const disposeController = new AbortController();
  /** Settled-promises of every entry point still running, so `dispose` can wait for them. */
  const inflight = new Set<Promise<unknown>>();
  /** `mission:initiative` pairs already logged as `initiative_linked_elsewhere`. */
  const warnedElsewhere = new Set<string>();

  /** The posture the tick and a transition both run; its default provider falls back to the charter's machine default. */
  const posturePorts: MissionPosturePorts | undefined = deps.posture && {
    defaultSandboxProvider: async () =>
      (await deps.defaultSandboxProvider?.()) ?? (await deps.posture?.defaultSandboxProvider()),
    toolsInSandbox: (personalityId, provider) =>
      deps.posture?.toolsInSandbox(personalityId, provider) ?? Promise.resolve(null),
  };
  const posturePort = posturePorts && createMissionPosture(posturePorts);

  interface Built {
    view: MissionStoreNoUpdate;
    audit: MissionAudit;
    machine: MissionStateMachine;
    runner: MissionRunner;
    charters: MissionCharterService;
    close(): void;
  }
  let built: Built | undefined;
  let notify: MissionNotify | undefined;

  /** Runs `fn` as an entry point `dispose` waits for. */
  async function guarded<T>(fn: () => Promise<T>): Promise<T> {
    const run = fn();
    const settled = run.then(
      () => undefined,
      () => undefined,
    );
    inflight.add(settled);
    try {
      return await run;
    } finally {
      inflight.delete(settled);
    }
  }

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

  /**
   * Think's ideas for a mission: each finding of the initiatives linked to it, keyed by finding id.
   * Only called after `initiatives.ready()` (the runner's `think.available`), so it never opens the ledger.
   */
  /**
   * The linked initiatives that belong to the mission's personality. A link to another
   * personality's initiative (written before `reconcile` refused it, or by hand) carries nothing
   * into Think. Pinned by `compose-missions-links.test.ts`, "an existing cross-personality link carries
   * no ideas and no briefs into Think".
   */
  const ownLinkedInitiatives = (missionId: string): string[] => {
    const personalityId = build().view.getMission(missionId)?.personalityId;
    return initiatives.missionLinks
      .linkedTo(missionId)
      .filter((id) => initiatives.store.getInitiative(id)?.personalityId === personalityId);
  };
  const briefs: MissionBriefPort = {
    listBriefsForMission: (missionId) => {
      const own = new Set(ownLinkedInitiatives(missionId));
      return initiatives.store.listBriefsForMission(missionId).filter((b) => {
        const exploration = initiatives.store.getExploration(b.explorationId);
        return exploration !== null && own.has(exploration.initiativeId);
      });
    },
  };
  const ideas: MissionIdeaPort = {
    ideasForMission: (missionId) =>
      ownLinkedInitiatives(missionId).flatMap((initiativeId) =>
        (initiatives.store.get(initiativeId)?.findings ?? []).map((f) => ({
          sourceRef: `finding:${f.id}`,
          title: f.claim.length > 120 ? `${f.claim.slice(0, 117)}...` : f.claim,
          bodyMd: `${f.claim}\n\nSource: ${f.sourceRef} (confidence ${f.confidence})`,
        })),
      ),
  };

  /** Opens the ledger. The disposer already exists, so a built store is always closed by it. */
  const build = (): Built => {
    if (disposed) throw new Error('missions_disposed: the missions runtime was disposed');
    if (built) return built;
    const store = new SQLiteMissionStore(dbPath);
    try {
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
        // The in-process answers a save asks: the registry and the posture. A probe the caller
        // supplies wins; unset ports leave the check unchecked (a save never guesses).
        ...(deps.codingAgents
          ? { codingAgentRegistered: async (name: string) => deps.codingAgents?.has(name) ?? null }
          : {}),
        ...(deps.posture
          ? {
              personalityToolsInSandbox: (personalityId: string, provider: string) =>
                deps.posture?.toolsInSandbox(personalityId, provider) ?? Promise.resolve(null),
            }
          : {}),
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
        ...(deps.maxAvailableLevel !== undefined
          ? { maxAvailableLevel: deps.maxAvailableLevel }
          : {}),
      });
      const reporter =
        deps.reportTurn === undefined
          ? undefined
          : new MissionReporter({
              store: view,
              audit,
              turn: deps.reportTurn,
              notify: () => notify,
              now: deps.now ?? (() => new Date()),
              timeZone: deps.timeZone ?? (() => Intl.DateTimeFormat().resolvedOptions().timeZone),
              defaultReportTime: initiativeDigestTime,
              ...(deps.isOwnerDm ? { ownerDm: deps.isOwnerDm } : {}),
              ...(deps.reportTurnTimeoutMs !== undefined
                ? { turnTimeoutMs: deps.reportTurnTimeoutMs }
                : {}),
              onError: (missionId, err) =>
                log.warn(
                  `mission ${missionId}: report: ${err instanceof Error ? err.message : String(err)}`,
                ),
            });
      const runner = new MissionRunner({
        ...(reporter ? { reporter } : {}),
        store: view,
        machine,
        audit,
        charters: {
          revalidate: (id, snapshot) => revalidateHeld(id, snapshot),
          load: (id) => service.load(id),
        },
        constitution: readConstitution,
        goals,
        ...(posturePort ? { posture: posturePort } : {}),
        ...(deps.codingAgents ? { codingAgents: deps.codingAgents } : {}),
        think: {
          available: () => initiatives.ready(),
          briefs,
          ideas,
        },
        ...(deps.now ? { now: deps.now } : {}),
        ...(deps.timeZone ? { timeZone: deps.timeZone } : {}),
        estimateUsd: deps.estimateUsd ?? (() => DEFAULT_ESTIMATE_USD),
        onError: (missionId, err) =>
          log.warn(`mission ${missionId}: ${err instanceof Error ? err.message : String(err)}`),
      });
      built = { view, machine, audit, runner, charters: service, close: () => store.close() };
      return built;
    } catch (err) {
      store.close();
      throw err;
    }
  };

  /** True while nothing is built, missions are off and no ledger exists: nothing to do, nothing to open. */
  async function inert(): Promise<boolean> {
    if (built) return false;
    if ((await readConstitution()).missions?.enabled === true) return false;
    return !(await storage.exists(dbPath));
  }

  /**
   * `cadence.report` default: the linked initiative's `delivery.digest_time` (its file, read through
   * Storage). `undefined` when nothing is linked or the file has no usable time.
   */
  async function initiativeDigestTime(missionId: string): Promise<string | undefined> {
    if (!(await initiatives.ready())) return undefined;
    for (const initiativeId of initiatives.missionLinks.linkedTo(missionId)) {
      const row = initiatives.store.getInitiative(initiativeId);
      const text = row === null ? null : await storage.read(row.configPath);
      if (text === null) continue;
      const parsed = parseInitiativeFile(text);
      if (parsed.ok && /^\d{1,2}:\d{2}$/.test(parsed.file.delivery.digest_time)) {
        return parsed.file.delivery.digest_time;
      }
    }
    return undefined;
  }

  /** A mission whose row is live: present and not stopped or ended. */
  const isLive = (missionId: string): boolean => {
    const state = build().view.getMission(missionId)?.state;
    return state !== undefined && state !== 'stopped' && state !== 'ended';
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
      // Enforced here and by `ownLinkedInitiatives`; pinned by `compose-missions-links.test.ts`,
      // "refuses to link an initiative of another personality".
      if (
        initiatives.store.getInitiative(initiativeId)?.personalityId !==
        build().view.getMission(missionId)?.personalityId
      ) {
        summary.refused.push({ initiativeId, code: 'initiative_wrong_personality' });
        continue;
      }
      // A holder that is stopped, ended or missing holds nothing: its link is stale, not "elsewhere".
      if (owner !== null && isLive(owner) && !confirm) {
        summary.refused.push({ initiativeId, code: 'initiative_linked_elsewhere' });
        const key = `${missionId}\u0000${initiativeId}`;
        if (!warnedElsewhere.has(key)) {
          warnedElsewhere.add(key);
          log.warn(
            `mission ${missionId}: initiative ${initiativeId} is linked to ${owner}; the owner must confirm the move`,
          );
        }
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

  type Locked<T> =
    | { held: true; value: T }
    | { held: false; holderPid: number | null; message: string };

  /** Runs `fn` holding the mission write lock; `held: false` when the lock stayed busy for `writeLockWaitMs`. */
  async function withWriteLock<T>(fn: () => Promise<T>): Promise<Locked<T>> {
    const lock = await tryAcquireMissionWriteLock(dataDir, deps.writeLockWaitMs ?? 15_000);
    if (!lock.ok) return { held: false, holderPid: lock.holderPid, message: lock.message };
    try {
      return { held: true, value: await fn() };
    } finally {
      lock.release();
    }
  }

  /** `MissionReporter`'s lock for its own store writes, after its turn: waits like any other write. */
  const reportLock: ReportLock = async (fn) => {
    const done = await withWriteLock(async () => fn());
    return done.held ? { held: true, value: done.value } : { held: false };
  };

  /** `revalidate` for a caller that already holds the lock (the tick). */
  async function revalidateHeld(
    missionId: string,
    snapshot?: Constitution,
  ): Promise<RevalidateResult> {
    const result = await build().charters.revalidate(missionId, snapshot);
    if (result.ok) await reconcileQuietly(missionId, result.charter.initiatives ?? []);
    return result;
  }

  const busy = (message: string) => failed('missions_busy', message);

  /**
   * Throws `posture_*` or `coding_agent_unknown` when a level 1+ mission may not be (re)activated:
   * its posture is not a sandbox (or no posture port is wired: `posture_unchecked`) or no registered
   * runner has its coding agent. A mission with no readable charter is left to the revalidation that
   * follows activation. Enforcer of "L1 with a local posture is refused at transition"; pinned by
   * `compose-missions-posture.test.ts`.
   */
  async function assertMayAct(missionId: string): Promise<void> {
    const b = build();
    const row = b.view.getMission(missionId);
    if (row === null || row.level < 1) return;
    const charter = await b.charters.load(missionId);
    if (charter === null) return;
    const posture = posturePort
      ? await posturePort(row, charter)
      : { ok: false as const, code: 'posture_unchecked' };
    if (!posture.ok) {
      throw new Error(
        `${posture.code}: mission ${missionId} at level ${row.level} acts only inside a sandbox`,
      );
    }
    if (deps.codingAgents) {
      const agent = resolveMissionCodingAgent(charter, deps.codingAgents);
      if (!agent.ok) {
        throw new Error(
          `${agent.code}: the "${agent.name}" runner is not registered for mission ${missionId}`,
        );
      }
    }
  }

  const runtime: MissionsRuntime = {
    tick: () =>
      guarded(async (): Promise<MissionsTickReport> => {
        if (disposed) return { skipped: 'disposed' };
        const enabled = (await readConstitution()).missions?.enabled === true;
        // Disabled with no ledger: nothing to pause, so open nothing and take no lock.
        if (!enabled && !built && !(await storage.exists(dbPath))) return { skipped: 'disabled' };
        const lock = await tryAcquireMissionWriteLock(dataDir);
        if (!lock.ok) {
          log.warn(`mission tick skipped: ${lock.message}`);
          return { skipped: 'locked', holderPid: lock.holderPid, message: lock.message };
        }
        let result: TickResult;
        let runner: MissionRunner;
        try {
          if (disposed) return { skipped: 'disposed' };
          runner = build().runner;
          // Phase 1, under the lock: decide, collect facts, write the report rows.
          result = await runner.tick({ deferReports: true });
          // A mission the tick ended (`stop.ends_on`) holds no initiative, like any ended mission.
          for (const m of result.missions) {
            if (m.outcome === 'ended') await reconcileQuietly(m.id, []);
          }
        } finally {
          lock.release();
        }
        // Phases 2 and 3, lock released: the LLM turns and sends; each store write re-takes the lock.
        await runner.flushReports({ signal: disposeController.signal, lock: reportLock });
        return { result };
      }),

    save: (input) =>
      guarded(async (): Promise<MissionsSaveResult> => {
        if (disposed) return DISPOSED;
        if (await inert()) return DISABLED;
        const done = await withWriteLock(() => saveHeld(input));
        return done.held ? done.value : busy(done.message);
      }),

    revalidate: (missionId, snapshot) =>
      guarded(async (): Promise<RevalidateResult> => {
        if (disposed) return DISPOSED;
        // Revalidating pauses missions and moves links; while missions are off the tick's kill
        // switch owns that, so the public entry point does nothing.
        if ((await readConstitution()).missions?.enabled !== true) return DISABLED;
        const done = await withWriteLock(() => revalidateHeld(missionId, snapshot));
        return done.held ? done.value : busy(done.message);
      }),

    transition: (missionId, change, actor, extra) =>
      guarded(async () => {
        // Throws on an illegal move, like the machine; `null` means the lock was busy.
        if (disposed) throw new Error(`${DISPOSED.code}: ${DISPOSED.message}`);
        if (await inert()) throw new Error(`${DISABLED.code}: ${DISABLED.message}`);
        const done = await withWriteLock(async () => {
          // The ceiling is read inside the lock, so it is the one the machine's count is compared to.
          const maxActive = (await readConstitution()).missions?.maxConcurrent;
          // Activate and resume: a level 1+ mission needs its sandbox posture and a registered
          // coding agent BEFORE the row moves, so a refusal leaves the mission as it was.
          if (change.state === 'active') await assertMayAct(missionId);
          const moved = build().machine.transition(
            missionId,
            change.state === 'active' && maxActive !== undefined && change.maxActive === undefined
              ? { ...change, maxActive }
              : change,
            actor,
            extra,
          );
          // A stopped or ended mission holds no initiative: release its links, one `fyi` each.
          if (moved.state === 'stopped' || moved.state === 'ended') {
            await reconcileQuietly(missionId, []);
          }
          // Activating or resuming revalidates in the same lock, so a mission whose charter no
          // longer validates (or whose file changed while it was paused) is back to `paused`
          // before this call returns, not at the next tick. Pinned by compose-missions-lifecycle.test.ts,
          // "activation and resume revalidate synchronously".
          if (moved.state === 'active') {
            // The row is already `active` here. A revalidation that throws, or that reports a
            // failure without pausing (`stale`), must not leave it active: pause it first.
            let failure: { thrown: unknown } | { code: string; message: string } | null = null;
            try {
              const checked = await revalidateHeld(missionId);
              if (!checked.ok) failure = { code: checked.code, message: checked.message };
            } catch (err) {
              failure = { thrown: err };
            }
            if (failure !== null) {
              const row = build().view.getMission(missionId);
              if (row?.state === 'active') {
                build().machine.transition(
                  missionId,
                  {
                    state: 'paused',
                    pausedReason: {
                      code: 'charter_invalid',
                      message:
                        'thrown' in failure
                          ? 'revalidation on resume failed'
                          : `${failure.code}: ${failure.message}`,
                    },
                  },
                  'system',
                );
              }
              if ('thrown' in failure) throw failure.thrown;
            }
            return build().view.getMission(missionId) ?? moved;
          }
          return moved;
        });
        return done.held ? done.value : null;
      }),

    open: () =>
      guarded(async (): Promise<MissionsParts> => {
        if (disposed) throw new Error(`${DISPOSED.code}: ${DISPOSED.message}`);
        if (await inert()) return { view: EMPTY_VIEW };
        return { view: readView(build().view) };
      }),
    decideIdea: (missionId, itemId, decision, actor, reason) =>
      guarded(async () => {
        if (disposed) throw new Error(`${DISPOSED.code}: ${DISPOSED.message}`);
        if (await inert()) throw new Error(`${DISABLED.code}: ${DISABLED.message}`);
        const done = await withWriteLock(async () =>
          build().machine.decideIdea(missionId, itemId, decision, actor, reason),
        );
        return done.held ? done.value : null;
      }),
    setNotify(next) {
      notify = next;
    },
    ports: {
      briefs,
      goals,
      ideas,
    },
    dispose() {
      disposed = true;
      disposeController.abort();
      disposal ??= (async () => {
        // Entry points that started before the flag keep running; wait until none is left.
        while (inflight.size > 0) await Promise.allSettled([...inflight]);
        built?.close();
        built = undefined;
      })();
      return disposal;
    },
  };
  // Registered before anything can be built, so a store opened later is always closed by it.
  deps.disposers.push('missions', () => runtime.dispose());
  return runtime;

  async function saveHeld(input: MissionsSaveInput): Promise<MissionsSaveResult> {
    const parsed = parseCharter(input.yaml);
    const confirm = input.confirmLinkElsewhere === true && isOwnerActor(input.actor);
    const charters = build().charters;
    if (parsed.ok && (await initiatives.ready())) {
      const taken = (parsed.charter.initiatives ?? []).filter((id) => {
        const owner = initiatives.missionLinks.linkOf(id);
        return owner !== null && owner !== parsed.charter.id && isLive(owner);
      });
      if (taken.length > 0 && !confirm) {
        return {
          ok: false,
          code: 'initiative_linked_elsewhere',
          message: `${taken.join(', ')} already linked to another mission; the owner must confirm`,
        };
      }
    }
    const saved = await charters.save(input);
    if (!saved.ok) return saved;
    const listed = parsed.ok ? (parsed.charter.initiatives ?? []) : [];
    try {
      const links = await reconcile(saved.mission.id, listed, input.actor.id, confirm);
      return { ...saved, links };
    } catch (err) {
      // The charter is committed; the next revalidate completes the links.
      log.warn(
        `mission ${saved.mission.id}: link reconcile failed: ${err instanceof Error ? err.message : String(err)}`,
      );
      return { ...saved, links: { linked: [], unlinked: [], refused: [] } };
    }
  }
}
