import { loadConstitution } from '@ethosagent/constitution';
import {
  createMissionAuditView,
  createMissionPosture,
  createMissionStateMachine,
  createMissionStoreView,
  isOwnerActor,
  MissionAudit,
  type MissionBriefAdoptPort,
  MissionCharterService,
  type MissionDecisionService,
  type MissionGoalPort,
  type MissionIdeaPort,
  type MissionNotify,
  type MissionPosturePorts,
  MissionReporter,
  MissionRunner,
  type MissionStateMachine,
  type PreflightProbes,
  parseCharter,
  type ReportLock,
  type RevalidateResult,
  resolveMissionCodingAgent,
  type TickResult,
} from '@ethosagent/mission-runner';
import { missionsDbPath, SQLiteMissionStore } from '@ethosagent/mission-store';
import type { Constitution, MissionActor, MissionStoreNoUpdate, Storage } from '@ethosagent/types';
import {
  type ActParts,
  buildActParts,
  createMissionActRuntime,
  createMissionGoalPort,
  UNBOUND_GITHUB_TOKENS,
} from './compose-missions-act';
import { type BreakerSends, createBreakerPass } from './compose-missions-breaker';
import { initiativeDigestTime } from './compose-missions-digest-time';
import {
  buildQuestionParts,
  questionMethods,
  type SendQuestionCard,
} from './compose-missions-questions';
import type {
  ComposeMissionsDeps,
  LinkSummary,
  MissionsParts,
  MissionsRuntime,
  MissionsSaveInput,
  MissionsSaveResult,
  MissionsTickReport,
} from './compose-missions-types';
import { createWakeRuntime } from './compose-missions-wake';
import { decideInitiative } from './initiative-decide';
import { EMPTY_VIEW, readView } from './mission-read-view';
import { tryAcquireMissionWriteLock } from './mission-write-lock';

/** Default cost estimate for one backlog item until the cost model lands (Task 4.x). */
const DEFAULT_ESTIMATE_USD = 1;

export type {
  ComposeMissionsDeps,
  LinkSummary,
  MissionsParts,
  MissionsReadView,
  MissionsRuntime,
  MissionsSaveInput,
  MissionsSaveResult,
  MissionsTickReport,
} from './compose-missions-types';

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
  /** Missions with a revalidation already scheduled by the act guard (`onStale`). */
  const staleQueued = new Set<string>();
  /**
   * The act guard's `onStale` owner: it never writes, so a refusal that a locked revalidate should
   * look at (charter changed, posture failed, mission expired) schedules ONE per mission at a time.
   */
  function scheduleRevalidate(missionId: string): void {
    if (disposed || staleQueued.has(missionId)) return;
    staleQueued.add(missionId);
    void runtime
      .revalidate(missionId)
      .catch(() => undefined)
      .finally(() => staleQueued.delete(missionId));
  }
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
    act: ActParts;
    questions: MissionDecisionService;
    atomic: <T>(fn: () => T) => T;
    close(): void;
  }
  let built: Built | undefined;
  let notify: MissionNotify | undefined;
  let sendQuestionCard: SendQuestionCard | undefined;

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

  const goals: MissionGoalPort = createMissionGoalPort(
    deps.goalStore,
    (missionId) => {
      const mission = build().view.getMission(missionId);
      if (mission === null) throw new Error(`mission_not_found: ${missionId}`);
      return mission.personalityId;
    },
    deps.startGoal ?? (async () => {}),
  );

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
  /** Set by the act run after `initiatives.ready()`: until then the act side reads no briefs and opens no ledger. */
  let briefsReady = false;
  const briefs: MissionBriefAdoptPort = {
    listBriefsForMission: (missionId) => {
      if (!briefsReady) return [];
      const own = new Set(ownLinkedInitiatives(missionId));
      return initiatives.store.listBriefsForMission(missionId).flatMap((b) => {
        const exploration = initiatives.store.getExploration(b.explorationId);
        return exploration !== null && own.has(exploration.initiativeId)
          ? [{ ...b, decidable: exploration.state === 'briefed' }]
          : [];
      });
    },
    // The bridge records only `adopt` and `park`; `dig_deeper` needs the initiative file and is the owner's.
    decide: (d, ctx) =>
      decideInitiative(
        {
          store: initiatives.store,
          file: async () => null,
          digDeeper: () => {
            throw new Error('dig_deeper_owner_only');
          },
        },
        d,
        ctx,
      ),
  };
  /**
   * Think's ideas for a mission: each finding of the initiatives linked to it, keyed by finding id.
   * Only called after `initiatives.ready()` (the runner's `think.available`), so it never opens the ledger.
   */
  const ideas: MissionIdeaPort = {
    ideasForMission: (missionId) =>
      ownLinkedInitiatives(missionId).flatMap((initiativeId) =>
        (initiatives.store.get(initiativeId)?.findings ?? []).map((f) => ({
          sourceRef: `finding:${f.id}`,
          title: f.claim.length > 120 ? `${f.claim.slice(0, 117)}...` : f.claim,
          bodyMd: `${f.claim}\n\nSource: ${f.sourceRef} (confidence ${f.confidence})`,
          // Fixed text, not the finding's: a finding is untrusted and these become their own body lines.
          // `discoverFeatures` (think/feature-discovery.ts) is what drafts a real effect and check.
          expectedEffect: 'Not estimated: this idea is a raw finding, not a drafted proposal.',
          check: 'The owner reads the finding and its source before adopting.',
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
              defaultReportTime: (id) => initiativeDigestTime(initiatives, storage, id),
              ...(deps.isOwnerDm ? { ownerDm: deps.isOwnerDm } : {}),
              ...(deps.reportTurnTimeoutMs !== undefined
                ? { turnTimeoutMs: deps.reportTurnTimeoutMs }
                : {}),
              onError: (missionId, err) =>
                log.warn(
                  `mission ${missionId}: report: ${err instanceof Error ? err.message : String(err)}`,
                ),
            });
      const act = buildActParts({
        store,
        view,
        audit,
        machine,
        charters: service,
        constitution: readConstitution,
        defaultSandboxProvider:
          posturePorts?.defaultSandboxProvider ??
          deps.defaultSandboxProvider ??
          (async () => undefined),
        ...(posturePort ? { posture: posturePort } : {}),
        ...(deps.codingAgents ? { codingAgents: deps.codingAgents } : {}),
        briefs,
        goals,
        estimateUsd: deps.estimateUsd ?? (() => DEFAULT_ESTIMATE_USD),
        onStale: scheduleRevalidate,
        tokens: deps.githubTokens ?? UNBOUND_GITHUB_TOKENS,
        gitExec: deps.gitExec,
        ...(deps.now ? { now: deps.now } : {}),
        ...(deps.timeZone ? { timeZone: deps.timeZone } : {}),
        ...(deps.maxAvailableLevel !== undefined
          ? { maxAvailableLevel: deps.maxAvailableLevel }
          : {}),
      });
      const bridge = act.bridge;
      const asking = buildQuestionParts({
        view,
        audit,
        machine,
        constitution: readConstitution,
        ledger: act.ledger,
        atomic: (fn) => store.atomic(fn),
        ownerChannelOf: async (id) => (await service.load(id))?.delivery?.owner_channel ?? null,
        notify: () => notify,
        sendCard: () => sendQuestionCard,
      });
      const runner = new MissionRunner({
        versions: asking.versions,
        ...(bridge
          ? {
              act: {
                run: async (mission, charter) => {
                  briefsReady = await initiatives.ready();
                  return bridge.run(mission, charter);
                },
              },
            }
          : {}),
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
          available: async () => {
            briefsReady = await initiatives.ready();
            return briefsReady;
          },
          briefs,
          ideas,
        },
        ...(deps.now ? { now: deps.now } : {}),
        ...(deps.timeZone ? { timeZone: deps.timeZone } : {}),
        estimateUsd: deps.estimateUsd ?? (() => DEFAULT_ESTIMATE_USD),
        onError: (missionId, err) =>
          log.warn(`mission ${missionId}: ${err instanceof Error ? err.message : String(err)}`),
      });
      built = {
        view,
        machine,
        audit,
        runner,
        charters: service,
        act,
        questions: asking.questions,
        atomic: (fn) => store.atomic(fn),
        close: () => store.close(),
      };
      return built;
    } catch (err) {
      store.close();
      throw err;
    }
  };

  /** The circuit breaker's tick pass (Task 3.3), built once here; it reads `build()` lazily. */
  const breakerPass = createBreakerPass({
    built: build,
    constitution: readConstitution,
    notify: () => notify,
    atomic: (fn) => build().atomic(fn),
    warn: (m) => log.warn(m),
  });

  /** True while nothing is built, missions are off and no ledger exists: nothing to do, nothing to open. */
  async function inert(): Promise<boolean> {
    if (built) return false;
    if ((await readConstitution()).missions?.enabled === true) return false;
    return !(await storage.exists(dbPath));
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
   * Limitation: this runs only on a move TO `active` (activate, resume). A level raise on an already
   * active mission, a charter save, and a kill-switch resume do not pass through it; they are covered
   * by the tick (`MissionRunner.#actingRefusal`: 'the tick pauses an active mission whose posture
   * turned local', `mission-posture.test.ts`; 'save refuses an unregistered runner; activation and
   * the tick re-check it', `compose-missions-posture.test.ts`) and by the per-call guard
   * (`MissionActGuard.check`, `mission-act-guard.test.ts`), so the gap is a tick of delay, not an
   * unchecked act.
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

  const wake = createWakeRuntime({
    built: () => build(),
    inert,
    guarded,
    withLock: withWriteLock,
    estimateUsd: () => DEFAULT_ESTIMATE_USD,
  });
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
        let sendBreakerCards: BreakerSends;
        try {
          if (disposed) return { skipped: 'disposed' };
          runner = build().runner;
          // Phase 1, under the lock: decide, collect facts, write the report rows.
          result = await runner.tick({ deferReports: true });
          // Task 3.3: trip the circuit breaker for failures that settled since the last tick; its
          // cards are queued here and sent below, after the lock.
          sendBreakerCards = await breakerPass();
          // A mission the tick ended (`stop.ends_on`) holds no initiative, like any ended mission.
          for (const m of result.missions) {
            if (m.outcome === 'ended') await reconcileQuietly(m.id, []);
          }
        } finally {
          lock.release();
        }
        // Phases 2 and 3, lock released: the LLM turns and sends; each store write re-takes the lock.
        await sendBreakerCards();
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
    setQuestionCardSender(next) {
      sendQuestionCard = next;
    },
    enqueueWake: wake.enqueue,
    recentWakes: wake.recent,
    ...questionMethods({
      guarded,
      disposed: () => disposed,
      inert,
      locked: withWriteLock,
      build: () => build(),
      refusals: { disabled: DISABLED, disposed: DISPOSED },
    }),
    ports: {
      briefs,
      goals,
      ideas,
    },
    act: createMissionActRuntime({
      built: () => build(),
      inert,
      constitution: readConstitution,
      sessionKeyOf: deps.sessionKeyOf ?? (async () => null),
      goalStore: deps.goalStore,
      codingAgents: deps.codingAgents,
      posture: posturePorts,
      defaultSandboxProvider: deps.defaultSandboxProvider,
    }),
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
