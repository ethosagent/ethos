import type {
  BacklogItem,
  Constitution,
  Mission,
  MissionActor,
  MissionBudgetCaps,
  MissionBudgetRefusalCode,
  MissionCharter,
  MissionEvent,
  MissionStore,
  MissionStoreNoUpdate,
} from '@ethosagent/types';
import { retryCounts, skippedByMission } from '../retry-item';
import { sha256 } from '../sha256';
import type { MissionStateMachine } from '../state-machine';
import type { MissionAudit } from '../tell/audit';
import { briefOptions, type IntakeBrief, type MissionBriefPort } from '../think/brief-intake';
import { isVersionVerifyItem } from '../think/version-plan';
import { yoloActive } from '../yolo-active';
import {
  type AdoptVerdict,
  fitsBudget,
  inGrant,
  optionEffects,
  scopeOpen,
} from './adopt-conditions';
import type { MissionBudget } from './budget';
import { type BudgetStop, budgetRequeues, budgetStopsOf } from './budget-stop';
import { reissuedFixes } from './ci-repair';
import type { DiagnoseDeps } from './diagnose-item';
import { buildGoalBrief } from './goal-brief';
import {
  type createOnGoalEnded,
  type EndedGoalRow,
  healEndedGoals,
  releaseEndedLinks,
  seedRequeues,
} from './goal-ended';
import {
  findGoalHold,
  GOAL_HOLD_TTL_MS,
  goalHoldFloor,
  goalWantUsd,
  newGoalHoldId,
  sizeGoalHold,
} from './goal-hold';
import { adoptPlanItems } from './plan-adopt';
import {
  BUILTIN_CODING_AGENT,
  type CodingAgentRegistry,
  resolveMissionCodingAgent,
} from './posture';
import { redraftEnds, releaseRedraftParks } from './redraft';
import { retryFailedItems } from './retry-failed';
import { type EarlierWhy, startWaitOf } from './start-wait';
import { clipText } from './text-limits';

/**
 * Which engine runs a mission goal: the ACP coding agent for `code` items, the native loop for the rest, and
 * `verify` for a version's verify item (`isVersionVerifyItem`): it plans (drafts its checks) on the native loop
 * like any goal, but its attempt runs no coding turn; the verifier runs the locked checks on the seeded
 * default branch (`MissionActBinding.wrapAttempt`, wiring).
 */
export type MissionGoalRunner =
  | { kind: 'acp'; agent: string }
  | { kind: 'native' }
  | { kind: 'verify' };

export { VERIFY_GOAL_USD } from './goal-hold';

/**
 * Write side of the Act link: turns an adopted item into a goal. Satisfied by the goal runner's
 * create, bound in `composeMissions` (Task 2.5c); mission-runner never imports goal-runner.
 * CONTRACT the binding must keep (`bridge.test.ts` pins the bridge's side of it):
 * - `create` dedupes on `backlogItemId`: a second call for the same item returns the first goal,
 *   whichever process calls it. The bridge also claims the item in the mission store first
 *   (`MissionStateMachine.claimBacklogForGoal`), so this is the second line, for a crashed claim.
 * - the goal belongs to `userId` (the OWNER's id, never the mission's), carries `origin`
 *   (`mission:<id>`) and runs in the sandbox keyed `workspaceKey` (`mission:<id>`), with `runner`.
 * L0 never calls it (`shadow.test.ts`, "L0 never calls MissionGoalPort.create").
 */
export interface MissionGoalPort {
  create(input: {
    missionId: string;
    backlogItemId: string;
    title: string;
    bodyMd: string;
    origin: string;
    userId: string;
    workspaceKey: string;
    runner: MissionGoalRunner;
    /** Advisory per-goal cost ceiling: the item's estimate. */
    maxCostUsd: number;
    /** Set for a restarted item (its retries plus seed requeues, 1 and up): a new goal, not the ended one it already had. */
    attempt?: number;
    /** The goal's attempt budget; set to 1 for a version's verify item, so a failure makes fix items, never a patch. */
    maxAttempts?: number;
  }): Promise<{ id: string }>;
}

/** What the bridge records at Gate 2: `adopt` an option, or `park` the brief (YOLO's refusal). */
export interface MissionBriefDecision {
  target: string;
  gate: 'gate2_adopt';
  verdict: 'adopt' | 'park';
  option?: string | null;
  reason?: string | null;
}
export type MissionBriefDecideResult =
  | { ok: true }
  | { ok: false; kind: 'not_found' | 'conflict' | 'invalid'; message: string };

/**
 * The brief port plus the decision seam. `decide` is `decideInitiative(port, d, ctx)` from
 * `packages/wiring/src/initiative-decide.ts` (the one writer of the initiative decision row,
 * `recordDecision`); bound in `composeMissions`. Briefs it lists must set `decidable: true` only
 * while their exploration is still `briefed`.
 */
export interface MissionBriefAdoptPort extends MissionBriefPort {
  decide(d: MissionBriefDecision, ctx: { decidedBy: string }): Promise<MissionBriefDecideResult>;
}

export interface ShadowBridgeDeps {
  store: Pick<MissionStore, 'listBacklog' | 'hasEvent' | 'getEvent'>;
  audit: Pick<MissionAudit, 'append'>;
  /** Estimated USD to build one item; wiring supplies it, from the mission's charter when it is given. */
  estimateUsd: (item: BacklogItem, charter?: MissionCharter) => number;
}

/**
 * Shadow mode (L0): for each adopted item, one `would_build` and one `would_ship` event (actor
 * `system`, `refId` the backlog item id, `refStore` `missions` because `mission_events.ref_store`
 * has no backlog store). Executes nothing: no goal, no sandbox, no ledger row.
 * Dedupe is on `kind` + `refId` through `MissionStore.hasEvent` (indexed), never on payload or a
 * timeline scan, and build and ship are checked separately: a crash between them is repaired by
 * writing the missing ship on the next tick (`shadow-review-fixes.test.ts`, "a crash between ...";
 * "a 70 KB title ..."; "an item id shaped like a secret ..."). In that repair the ship links to the
 * item's decision event, since the port has no lookup of the build event's id.
 * Limitation: an item edited after its record is not re-estimated.
 */
export class ShadowBridge {
  readonly #deps: ShadowBridgeDeps;

  constructor(deps: ShadowBridgeDeps) {
    this.#deps = deps;
  }

  /** Returns the ids of the items this call wrote at least one event for. */
  run(mission: Mission, charter: MissionCharter): string[] {
    const { store, audit } = this.#deps;
    const repos = (charter.grant.github?.repos ?? []).map(
      (r) => `${charter.grant.github?.org}/${r}`,
    );
    const out: string[] = [];
    for (const item of store.listBacklog(mission.id, 'adopted')) {
      const hasBuild = store.hasEvent(mission.id, 'would_build', item.id);
      const hasShip = store.hasEvent(mission.id, 'would_ship', item.id);
      if (hasBuild && hasShip) continue;
      const decision = item.decisionEventId === null ? null : store.getEvent(item.decisionEventId);
      const decisionId = decision?.missionId === mission.id ? decision.id : undefined;
      const base = {
        missionId: mission.id,
        actor: 'system' as const,
        refStore: 'missions' as const,
        refId: item.id,
      };
      let parentId = decisionId;
      if (!hasBuild) {
        parentId = audit.append({
          ...base,
          kind: 'would_build',
          ...(decisionId !== undefined ? { parentId: decisionId } : {}),
          payload: {
            shadow: true,
            item_id: item.id,
            title: item.title,
            estimated_usd: this.#deps.estimateUsd(item, charter),
          },
        }).id;
      }
      if (!hasShip) {
        audit.append({
          ...base,
          kind: 'would_ship',
          ...(parentId !== undefined ? { parentId } : {}),
          payload: { shadow: true, item_id: item.id, title: item.title, repos },
        });
      }
      out.push(item.id);
    }
    return out;
  }
}

export interface ActBridgeDeps {
  store: Pick<
    MissionStoreNoUpdate,
    | 'listBacklog'
    | 'insertBacklogItem'
    | 'listVersions'
    | 'spentToday'
    | 'listReservations'
    | 'listEvents'
    | 'hasEvent'
  >;
  audit: Pick<MissionAudit, 'append'>;
  machine: Pick<
    MissionStateMachine,
    | 'adoptByMission'
    | 'rejectByMission'
    | 'retryByMission'
    | 'parkByMission'
    | 'claimBacklogForGoal'
    | 'linkBacklogGoal'
    | 'releaseBacklogClaim'
  > &
    Partial<
      Pick<
        MissionStateMachine,
        | 'skipByMission'
        | 'splitByMission'
        | 'requeueAfterSeed'
        | 'settleParkedBacklog'
        | 'settleBacklogForGoal'
        | 'restoreBudgetStop'
      >
    >;
  briefs: MissionBriefAdoptPort;
  goals: MissionGoalPort;
  /** What a failed item's diagnosis reads and alerts through (plan D1, `retryFailedItems`). */
  diagnose: DiagnoseDeps;
  /**
   * Holds a goal's cap before the goal exists (`goal-hold.ts`); the goal's end settles it (`createOnGoalEnded`).
   * `room` sizes the hold to what the budget has left (`sizeGoalHold`); absent, the whole cap is asked for.
   */
  budget: Pick<MissionBudget, 'reserve' | 'release'> &
    Partial<Pick<MissionBudget, 'room' | 'roomLimit' | 'settle'>>;
  /** Read per run, so turning `missions.allowYolo` off takes effect on the next one. */
  constitution: () => Promise<Constitution>;
  /** The mission's caps now (the same function `MissionBudget` takes). */
  caps: (missionId: string) => Promise<MissionBudgetCaps>;
  /** USD held for one item, and the goal's `maxCostUsd`; the charter lets wiring read `grant.spend.usd_per_goal`. */
  estimateUsd: (item: BacklogItem, charter?: MissionCharter) => number;
  codingAgents: CodingAgentRegistry;
  /** The OWNER's goal user id for this mission (never the mission's own id). */
  ownerUserId: (mission: Mission, charter: MissionCharter) => string;
  /** Marks a backlog item as a bug fix (exempt from a scope lock); default never. */
  isBug?: (item: Pick<BacklogItem, 'sourceKind'>) => boolean;
  now?: () => number;
  /**
   * What the lander and the seed need to know about a goal: its status, how it was verified and its checked
   * commit. Present together with `hasBox`: a code item does not start while an earlier done plan code item's
   * goal is still in review, is `verified`/`human` with no commit recorded yet, or (with a git remote granted) has
   * a commit the lander has not merged yet (`waiting_earlier_item`, `startWaitOf` in start-wait.ts); cifix and
   * vfix items are exempt. A goal that ended at `verified_host` or `unverified` never gets a commit and never
   * waits. Absent: the rule is off.
   */
  goalWorkOf?: (
    goalId: string,
  ) => (EndedGoalRow & { verifiedSha?: string | null }) | null | undefined;
  /**
   * The goal-ended handling (`createOnGoalEnded`). With `goalWorkOf`, an `in_goal` item whose goal the store
   * holds terminal goes through it each run (`healEndedGoals`, audit finding 12). Absent: no reconcile.
   */
  onGoalEnded?: ReturnType<typeof createOnGoalEnded>;
  /** True when the mission's goals run in a box (not the host provider); with no box nothing seeds from earlier work. */
  hasBox?: (charter: MissionCharter) => Promise<boolean>;
  /** How long a claim with no goal waits before another run may retry it. Default 5 minutes. */
  reclaimAfterMs?: number;
  /**
   * True when a goal's latest drafted checks hold a strong check under the current rule (`releaseRedraftParks`
   * re-queues an item a `weak_spec` redraft stopped when its draft is strong now). Absent: no such re-queue.
   */
  draftStrongNow?: (goalId: string) => boolean;
}

export interface ActBridgeResult {
  /** Backlog items this run adopted without a person. */
  adopted: string[];
  /** Explorations a YOLO mission parked, with the refusal code (a `decision` event carries the reason). */
  rejected: Array<{ explorationId: string; code: string }>;
  /** Explorations left for the owner (non-YOLO, a condition failed). Nothing was written for them. */
  waiting: string[];
  goals: Array<{ itemId: string; goalId: string }>;
  /**
   * The budget refused a goal hold this run (the first refusal; `usd` is the hold asked for): later items
   * whose hold is at least `usd` are not tried this run, smaller holds still are. `BlockedTracker` shows it
   * as `goal_budget_refused`; pinned by `bridge-budget.test.ts`.
   */
  budgetRefused?: { code: MissionBudgetRefusalCode; usd: number; capUsd: number; usedUsd: number };
  /** A goal the runner stopped at its cost cap that still waits for budget (`goal_budget_stopped`; `settleBudgetStops`). */
  budgetStopped?: BudgetStop | undefined;
  /**
   * An item the run did not start and why (the first one): `seed_waiting` (a seed block, retried within
   * 10 minutes) or `waiting_earlier_item`. `BlockedTracker` shows it as the code of the same name.
   */
  startBlocked?: {
    code: 'seed_waiting' | 'waiting_earlier_item';
    itemId: string;
    title: string;
    /** `seed_waiting`: `<title>\n<folder>\n<remote>\n<paths>`. */
    detail?: string;
    /** `waiting_earlier_item`: the earlier item's title and id (the id names it in the retry command). */
    earlierTitle?: string;
    earlierId?: string;
    /** `waiting_earlier_item`: what the earlier goal waits for, which decides the fix the owner is shown. */
    earlierWhy?: EarlierWhy;
  };
}

const DEFAULT_RECLAIM_MS = 5 * 60_000;
const TITLE_MAX = 120;
const BODY_MAX = 4_000;
const DETAIL_MAX = 300;

/** `mission:<id>`: the mission's actor, goal origin and sandbox workspace key. */
const missionKey = (mission: Mission): MissionActor => `mission:${mission.id}` as MissionActor;

const normalize = (text: string) => text.trim().replace(/\s+/g, ' ').toLowerCase();

/**
 * The id of the backlog item a brief option becomes: deterministic, so a second host derives the same row.
 * The mission is in the hash (audit finding 9): backlog ids are one key space, and two missions can share an
 * exploration, so without it the second mission's insert hit the first's row. Pinned by `bridge.test.ts`.
 */
export const briefItemId = (missionId: string, explorationId: string, option: string): string =>
  `brief-${explorationId}-${sha256(`${missionId}\n${normalize(option)}`).slice(0, 12)}`;

/** The id rows written before the mission was hashed in carry; `#ensureItem` still finds them. */
export const legacyBriefItemId = (explorationId: string, option: string): string =>
  `brief-${explorationId}-${sha256(normalize(option)).slice(0, 12)}`;

/**
 * Act, level 1 and up (plan D4, D6): a brief the mission may adopt on its own becomes a backlog
 * item and a goal; everything else waits for the owner. `run` does, per mission:
 * 1. Auto-adopt. For each decidable brief (`IntakeBrief.decidable`, newest version per exploration)
 *    whose recommended option is one of its options, all three of D4's conditions must hold
 *    (`adopt-conditions.ts`: in grant, fits budget, scope not locked or a pre-mortem/bug item).
 *    Holding: the item is inserted as `proposed` (deterministic id, so a second host reuses it),
 *    then `MissionBriefAdoptPort.decide` records the Gate 2 `adopt` (the initiative store's one
 *    writer; a brief already decided elsewhere answers `conflict` and the bridge stops there),
 *    `decidedBy` `mission:<id>` (or `mission:auto` under YOLO), then `adoptByMission` moves the item
 *    to `adopted` with a `decision` event as `decision_event_id`. Not holding: non-YOLO writes
 *    nothing and the brief waits; YOLO (mission mode `yolo` AND constitution `missions.allowYolo`)
 *    parks the brief as `mission:auto` and logs a `decision` event with the code and reason.
 * 2. Goals. Every `adopted` item (this run's and the owner's) is claimed in the mission store
 *    (`claimBacklogForGoal`: `adopted` to `in_goal`, one winner across hosts), then
 *    `MissionGoalPort.create` is called with the owner's user id, origin `mission:<id>`, the mission
 *    workspace key `mission:<id>` and the runner (`code` items: the charter's resolved coding agent;
 *    others: the native loop), then `linkBacklogGoal` stores the goal id (UNIQUE) and appends a
 *    `goal` event. A refused create gives the claim back; a refused link (the item is linked to another goal)
 *    gives back the hold that start took, with an `fyi` `goal_link_refused`. A claim whose process died before linking
 *    is retried after `reclaimAfterMs`; the port dedupes on `backlogItemId`.
 *    Before the create the estimate is HELD (`MissionBudget.reserve`, the race-free check; a refusal
 *    leaves the item `adopted` with an `fyi` `budget_refused_<code>` and no goal), and given back if
 *    the create fails; the goal's end settles it (`createOnGoalEnded`). `bridge-budget.test.ts`.
 * 1b. Plan items. Before any goal starts, the `proposed` items the version planner wrote for the
 *    current locked version (`source_kind` `plan`) are adopted through the same conditions by
 *    `adoptPlanItems` (`plan-adopt.ts`, pinned by `plan-adopt.test.ts`); only one `code` goal is
 *    in flight at a time because goals share the one box and repo. A version's verify item
 *    (`isVersionVerifyItem`) starts only once every other plan item of its version is finished
 *    (`othersFinished`), and its goal gets `maxAttempts: 1` (plan C1; `bridge.test.ts`).
 * Idempotence across hosts is the stores' atomicity, never an in-memory set (`bridge.test.ts`,
 * "dedupes on backlogItemId", "two bridges on one db file"). Limitations: the adopt-time budget
 * check is advisory (the hold above is the enforcing one); a crash between `decide` and
 * `adoptByMission` leaves a `proposed` item the owner can adopt from the Ideas tab.
 */
export class ActBridge {
  readonly #deps: ActBridgeDeps;

  constructor(deps: ActBridgeDeps) {
    this.#deps = deps;
  }

  async run(mission: Mission, charter: MissionCharter): Promise<ActBridgeResult> {
    const out: ActBridgeResult = { adopted: [], rejected: [], waiting: [], goals: [] };
    if (mission.level < 1 || mission.state !== 'active') return out;
    const yolo = yoloActive(mission.mode, await this.#deps.constitution());
    await this.#adopt(mission, charter, yolo, out);
    // The planner's items of the current version (`plan-adopt.ts`), before any goal starts.
    out.adopted.push(...(await adoptPlanItems(this.#deps, mission, charter, yolo)));
    // An item whose goal already ended in the goal store but was never reported settles first (finding 12).
    const { goalWorkOf, onGoalEnded } = this.#deps;
    if (goalWorkOf !== undefined && onGoalEnded !== undefined) {
      healEndedGoals(
        {
          store: this.#deps.store,
          goalWorkOf,
          onGoalEnded,
          ...(this.#deps.now ? { now: this.#deps.now } : {}),
        },
        mission.id,
      );
    }
    // A goal stopped at its cost cap is told once and its item restarts once the budget allows (`budget-stop.ts`),
    // before any failed item is diagnosed: a cap stop is a wait for budget, never a diagnosed failure.
    out.budgetStopped = await budgetStopsOf(this.#deps, mission, charter);
    // A failed item is diagnosed before anything retries it (plan D1); under YOLO the diagnosis decides (two more
    // runs, a park as an Ethos bug, or a block), in standard mode it is an owner question (`retryFailedItems`).
    await retryFailedItems(this.#deps, mission, yolo, charter);
    // An item linked again to a goal that already ended (`releaseEndedLinks`) goes back to `adopted` first.
    const { requeueAfterSeed } = this.#deps.machine;
    if (requeueAfterSeed !== undefined) {
      releaseEndedLinks(
        {
          store: this.#deps.store,
          machine: { requeueAfterSeed: requeueAfterSeed.bind(this.#deps.machine) },
        },
        mission.id,
      );
    }
    // An item a YOLO redraft's cancel parked before such a cancel re-queued it goes back too (`releaseRedraftParks`).
    const { settleParkedBacklog } = this.#deps.machine;
    if (settleParkedBacklog !== undefined) {
      releaseRedraftParks(
        {
          store: this.#deps.store,
          machine: { settleParkedBacklog: settleParkedBacklog.bind(this.#deps.machine) },
          audit: this.#deps.audit,
          ...(this.#deps.draftStrongNow ? { draftStrongNow: this.#deps.draftStrongNow } : {}),
        },
        mission.id,
      );
    }
    await this.#startGoals(mission, charter, out);
    return out;
  }

  async #adopt(
    mission: Mission,
    charter: MissionCharter,
    yolo: boolean,
    out: ActBridgeResult,
  ): Promise<void> {
    const { store, briefs, machine, audit } = this.#deps;
    const newest = new Map<string, IntakeBrief>();
    for (const b of briefs.listBriefsForMission(mission.id)) {
      const seen = newest.get(b.explorationId);
      if (seen === undefined || b.version > seen.version) newest.set(b.explorationId, b);
    }
    const decidedBy: MissionActor = yolo ? 'mission:auto' : missionKey(mission);
    // Read once; an item this run inserts is appended below, so the next draft's rank sees it.
    const backlog = store.listBacklog(mission.id);
    let suggestions: MissionEvent[] | undefined;
    for (const brief of newest.values()) {
      if (brief.decidable !== true || brief.partial) continue;
      const options = briefOptions(brief.bodyMd);
      if (options.length === 0) continue;
      const want = brief.recommendedOption === null ? '' : normalize(brief.recommendedOption);
      const index = options.findIndex((o) => normalize(o) === want);
      const option = options[index];
      suggestions ??= store.listEvents(mission.id).filter((e) => e.kind === 'suggestion');
      const suggestion = suggestions.find(
        (e) => e.refId === brief.id && indexOf(e.payloadJson) === index,
      );
      const draft = this.#draft(mission, brief, option ?? '', backlog);
      const verdict: AdoptVerdict =
        option === undefined
          ? {
              ok: false,
              code: 'no_recommended_option',
              detail: 'the recommended option is not one of the options',
            }
          : await this.#conditions(mission, charter, draft, option);
      if (!verdict.ok) {
        if (!yolo) {
          out.waiting.push(brief.explorationId);
          continue;
        }
        const reason = `${verdict.code}: ${verdict.detail}`;
        const parked = await briefs.decide(
          { target: brief.explorationId, gate: 'gate2_adopt', verdict: 'park', reason },
          { decidedBy },
        );
        if (!parked.ok) continue;
        audit.append({
          missionId: mission.id,
          kind: 'decision',
          actor: decidedBy,
          refStore: 'initiatives',
          refId: brief.id,
          ...(suggestion !== undefined ? { parentId: suggestion.id } : {}),
          payload: {
            decision: 'reject',
            code: verdict.code,
            reason: clipText(reason, DETAIL_MAX),
            exploration_id: brief.explorationId,
            option: clipText(option ?? '', TITLE_MAX),
          },
        });
        out.rejected.push({ explorationId: brief.explorationId, code: verdict.code });
        continue;
      }
      if (option === undefined) continue;
      const legacyId = legacyBriefItemId(brief.explorationId, option);
      const item = this.#ensureItem(mission, brief, draft, suggestion, legacyId);
      if (!backlog.some((i) => i.id === item.id)) backlog.push(item);
      const decided = await briefs.decide(
        { target: brief.explorationId, gate: 'gate2_adopt', verdict: 'adopt', option },
        { decidedBy },
      );
      // `conflict`: decided elsewhere (the owner, or another host won). The item stays `proposed`.
      if (!decided.ok || item.state !== 'proposed') continue;
      machine.adoptByMission(mission.id, item.id, decidedBy, 'auto-adopted: in grant, in budget');
      out.adopted.push(item.id);
    }
  }

  #draft(
    mission: Mission,
    brief: IntakeBrief,
    option: string,
    existing: BacklogItem[],
  ): BacklogItem {
    const effects = optionEffectsOf(option);
    return {
      id: briefItemId(mission.id, brief.explorationId, option),
      missionId: mission.id,
      versionId: null,
      milestoneId: null,
      sourceKind: 'brief',
      sourceRef: brief.id,
      title: clipText(option.split('\n')[0] ?? option, TITLE_MAX),
      bodyMd: clipText(option, BODY_MAX),
      kind: effects ? 'code' : 'other',
      rank: existing.reduce((max, i) => Math.max(max, i.rank), 0) + 1,
      state: 'proposed',
      decisionEventId: null,
      goalId: null,
      createdAt: '',
      updatedAt: '',
    };
  }

  async #conditions(
    mission: Mission,
    charter: MissionCharter,
    draft: BacklogItem,
    option: string,
  ): Promise<AdoptVerdict> {
    const { store } = this.#deps;
    const grant = inGrant(mission, charter, option);
    if (!grant.ok) return grant;
    // The least its goal could start with (`goalHoldFloor`): the start sizes the hold to the budget left.
    const budget = await fitsBudget(
      mission,
      goalHoldFloor(this.#deps.estimateUsd(draft, charter)),
      {
        store,
        caps: this.#deps.caps,
        nowMs: (this.#deps.now ?? Date.now)(),
      },
    );
    if (!budget.ok) return budget;
    return scopeOpen(mission, draft, store.listVersions(mission.id), this.#deps.isBug);
  }

  /** Inserts the `proposed` item (or returns the row another host already wrote) and announces it once. */
  #ensureItem(
    mission: Mission,
    brief: IntakeBrief,
    draft: BacklogItem,
    suggestion: MissionEvent | undefined,
    legacyId: string,
  ): BacklogItem {
    const { store, audit } = this.#deps;
    // A row written under the old id (`legacyBriefItemId`) is this option's item too: never a second one.
    const find = () =>
      store.listBacklog(mission.id).find((i) => i.id === draft.id || i.id === legacyId);
    let item = find();
    if (item === undefined) {
      try {
        item = store.insertBacklogItem({
          id: draft.id,
          missionId: mission.id,
          sourceKind: 'brief',
          sourceRef: brief.id,
          title: draft.title,
          bodyMd: draft.bodyMd,
          kind: draft.kind,
          rank: draft.rank,
        });
      } catch (err) {
        // Two hosts inserting the same deterministic id: the primary key refuses the second.
        item = find();
        if (item === undefined) throw err;
      }
    }
    if (!store.hasEvent(mission.id, 'backlog_item', item.id)) {
      audit.append({
        missionId: mission.id,
        kind: 'backlog_item',
        actor: 'system',
        refStore: 'missions',
        refId: item.id,
        ...(suggestion !== undefined ? { parentId: suggestion.id } : {}),
        payload: { backlogItemId: item.id, sourceKind: 'brief', sourceRef: brief.id },
      });
    }
    return item;
  }

  async #startGoals(
    mission: Mission,
    charter: MissionCharter,
    out: ActBridgeResult,
  ): Promise<void> {
    const { store, machine, goals, audit, codingAgents, budget } = this.#deps;
    const actor = missionKey(mission);
    const reclaimBefore = new Date(
      (this.#deps.now ?? Date.now)() - (this.#deps.reclaimAfterMs ?? DEFAULT_RECLAIM_MS),
    ).toISOString();
    const todo = store
      .listBacklog(mission.id)
      .filter((i) => i.state === 'adopted' || (i.state === 'in_goal' && i.goalId === null))
      .sort((a, b) => a.rank - b.rank);
    const events = store.listEvents(mission.id);
    for (const listed of todo) {
      // A version's verify item runs only on the integrated main: after every other plan item of it.
      if (
        isVersionVerifyItem(listed) &&
        !othersFinished(store.listBacklog(mission.id), listed, events)
      ) {
        continue;
      }
      // A requeued seed block waits 10 minutes; a code goal never builds on earlier work nobody accepted.
      const waits = await startWaitOf(this.#deps, mission, charter, listed, events);
      if (waits !== undefined) {
        out.startBlocked ??= waits;
        continue;
      }
      // One code goal in flight per mission: they share the one box and repo (`plan-adopt.test.ts`).
      // The item's own stale claim does not count against it.
      if (
        listed.kind === 'code' &&
        store
          .listBacklog(mission.id)
          .some((i) => i.kind === 'code' && i.state === 'in_goal' && i.id !== listed.id)
      ) {
        continue;
      }
      const item = machine.claimBacklogForGoal(mission.id, listed.id, { reclaimBefore });
      if (item === null) continue;
      const fyi = (code: string, detail: string) =>
        audit.append({
          missionId: mission.id,
          kind: 'fyi',
          actor: 'system',
          refStore: 'missions',
          refId: item.id,
          payload: { code, title: clipText(`${code}: ${detail}`, DETAIL_MAX), item_id: item.id },
        });
      const verifyOnly = isVersionVerifyItem(item);
      let runner: MissionGoalRunner = verifyOnly ? { kind: 'verify' } : { kind: 'native' };
      if (item.kind === 'code' && !verifyOnly) {
        const agent = resolveMissionCodingAgent(charter, codingAgents);
        if (!agent.ok) {
          machine.releaseBacklogClaim(mission.id, item.id);
          fyi(agent.code, `no registered runner named "${agent.name}"`);
          continue;
        }
        if (agent.name !== BUILTIN_CODING_AGENT) runner = { kind: 'acp', agent: agent.name };
      }
      // The hold is taken BEFORE the goal exists (a claim retried after a crash reuses its hold);
      // a refused hold means no goal: the item goes back to `adopted` for a later tick.
      const want = goalWantUsd(item, this.#deps.estimateUsd(item, charter));
      const existing = findGoalHold(store, mission.id, item.id);
      let holdId = existing?.id;
      // Finding 2: the cap cut to what the budget has left, never under the floor (`sizeGoalHold`); a retried
      // claim keeps the hold it already took, so its goal runs under that same amount.
      const maxCostUsd =
        existing !== null
          ? Math.min(want, existing.reservedUsd)
          : sizeGoalHold(want, (await budget.room?.(mission.id)) ?? Number.POSITIVE_INFINITY);
      if (holdId === undefined) {
        // Once a hold of X is refused, a hold of X or more would be refused the same way this run, so such
        // items wait for the next tick without a refusal event each. A smaller hold (a verify item, a goal
        // with a lower cap) is still tried, except with no machine ceiling, which refuses any amount. An item
        // that already has a hold (a retried claim) is not affected.
        const refused = out.budgetRefused;
        if (
          refused !== undefined &&
          (refused.code === 'no_global_ceiling' || maxCostUsd >= refused.usd - 1e-9)
        ) {
          machine.releaseBacklogClaim(mission.id, item.id);
          continue;
        }
        const held = await budget.reserve({
          missionId: mission.id,
          actor,
          usd: maxCostUsd,
          ttlMs: GOAL_HOLD_TTL_MS,
          id: newGoalHoldId(item.id),
        });
        if (!held.ok) {
          machine.releaseBacklogClaim(mission.id, item.id);
          fyi(
            `budget_refused_${held.code}`,
            `$${maxCostUsd} over $${held.capUsd} (used $${held.usedUsd})`,
          );
          out.budgetRefused = {
            code: held.code,
            usd: maxCostUsd,
            capUsd: held.capUsd,
            usedUsd: held.usedUsd,
          };
          continue;
        }
        holdId = held.reservation.id;
      }
      // A seed requeue or a YOLO redraft ended a goal with no retry decision: each counts too, so this start is a new
      // goal (`seedRequeues`, `redraftEnds`).
      const ends = store.listEvents(mission.id);
      const attempt =
        retryCounts(ends, item.id).total +
        seedRequeues(ends, item.id) +
        redraftEnds(ends, item.id) +
        budgetRequeues(ends, item.id);
      let goal: { id: string };
      try {
        goal = await goals.create({
          ...(attempt > 0 ? { attempt } : {}),
          missionId: mission.id,
          backlogItemId: item.id,
          title: item.title,
          bodyMd: buildGoalBrief({
            missionTitle: charter.title,
            outcome: charter.outcome,
            item,
            backlog: store.listBacklog(mission.id),
            events: store.listEvents(mission.id),
          }),
          origin: actor,
          userId: this.#deps.ownerUserId(mission, charter),
          workspaceKey: actor,
          runner,
          maxCostUsd,
          ...(verifyOnly ? { maxAttempts: 1 } : {}),
        });
      } catch (err) {
        budget.release(holdId, actor);
        machine.releaseBacklogClaim(mission.id, item.id);
        fyi('goal_create_failed', String(err));
        continue;
      }
      if (machine.linkBacklogGoal(mission.id, item.id, goal.id, actor) !== null) {
        out.goals.push({ itemId: item.id, goalId: goal.id });
      } else {
        // The item is linked to another goal, so this goal is not the item's: the hold this start took is given
        // back (a reused hold stays with the goal it was taken for) and the refusal is said, never a quiet orphan.
        if (existing === null) budget.release(holdId, actor);
        const linked = store.listBacklog(mission.id).find((i) => i.id === item.id)?.goalId;
        fyi(
          'goal_link_refused',
          `goal ${goal.id} not linked: the item is linked to ${linked ?? 'no goal'}`,
        );
      }
    }
  }
}

/**
 * True when every OTHER plan item of `verify`'s version is finished: `done`, or `rejected` by the mission's own
 * skip (`skippedByMission`), the same exemption `MissionVersions.achieveIfDone` makes; a turned-down CI fix the
 * mission issued again (`reissuedFixes`) is left out, as there. Anything else (moving,
 * failed, parked, rejected by a person) keeps the verify item waiting (plan C1).
 */
export function othersFinished(
  backlog: readonly BacklogItem[],
  verify: BacklogItem,
  events: readonly MissionEvent[],
): boolean {
  const replaced = reissuedFixes(events);
  return backlog
    .filter(
      (i) =>
        i.sourceKind === 'plan' &&
        i.versionId === verify.versionId &&
        i.id !== verify.id &&
        !replaced.has(i.id),
    )
    .every((i) => i.state === 'done' || (i.state === 'rejected' && skippedByMission(events, i.id)));
}

/** True when the option names a repo or path (a `code` item): its effects are not just sandbox-local. */
function optionEffectsOf(option: string): boolean {
  return optionEffects(option).some((e) => e.class !== 'workspace');
}

function indexOf(payloadJson: string): number {
  try {
    const parsed: unknown = JSON.parse(payloadJson);
    const index = (parsed as { index?: unknown } | null)?.index;
    return typeof index === 'number' ? index : -1;
  } catch {
    return -1;
  }
}
