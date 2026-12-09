import type {
  BacklogItem,
  Mission,
  MissionCharter,
  MissionStoreNoUpdate,
  MissionVersion,
} from '@ethosagent/types';
import { z } from 'zod';
import { currentVersion } from '../current-version';
import { sha256 } from '../sha256';
import type { MissionAudit } from '../tell/audit';
import { fyiPayloads, oneLine, Text } from './model-text';
import { premortemsOf } from './premortem';

/** Most items one version plan holds; a longer answer is refused whole. */
export const MAX_PLAN_ITEMS = 8;
/** Most model attempts per version spec; past it the one-item fallback is written. */
export const MAX_PLAN_ATTEMPTS = 3;

/** Longest text of each plan item field; the planner prompt states them (`planPrompt`) and `PlanSchema` enforces them. */
export const PLAN_FIELD_LIMITS = { title: 120, bodyMd: 4000, check: 1000 } as const;
/** Longest rejection reason kept on a `plan_attempt` fyi and shown back to the model. */
const REASON_MAX = 240;

// Model text carries no control character or line separator (`Text`, `./model-text`): a plan item is
// shown to the owner and handed to a coding goal, so a newline must not forge a line such as "Check:".
const PlanSchema = z.object({
  items: z
    .array(
      z.object({
        title: Text(PLAN_FIELD_LIMITS.title),
        // Room for a prescriptive brief (Builds on, Before you start, Steps, Done when) on one line.
        bodyMd: Text(PLAN_FIELD_LIMITS.bodyMd),
        // A check is a shell command, often a pipeline: 1000 characters.
        check: Text(PLAN_FIELD_LIMITS.check),
        kind: z.enum(['code', 'other']),
        covers: z.array(Text(64)).max(10).default([]),
      }),
    )
    .min(1)
    .max(MAX_PLAN_ITEMS),
});

/** One validated plan item. `covers` names the premortem check ids the item's work answers. */
export interface PlanItem {
  title: string;
  bodyMd: string;
  check: string;
  kind: 'code' | 'other';
  covers: string[];
}

export interface VersionPlanInput {
  missionId: string;
  versionId: string;
  doneWhenMd: string;
  /** The locked premortem's checks (absent for v0): the plan must cover each one. */
  premortemChecks?: Array<{ id: string; text: string }>;
  /** Why the newest earlier attempt for this spec was rejected (`plan_attempt` fyi `reason`); the prompt tells the model. */
  previousRejection?: string;
}

/**
 * The LLM behind the plan. The answer is untrusted data: `checkVersionPlan` (`MissionPlanner.ensure`) is the only reader, so a
 * model that returns anything but the shape is the same as no answer.
 */
export interface VersionPlanPort {
  draft(input: VersionPlanInput): Promise<unknown>;
}

/**
 * The validated plan, or null when `raw` is not the shape (`PlanSchema`: at most `MAX_PLAN_ITEMS`
 * single-line items), repeats a title, or (when `premortemChecks` is given) leaves a premortem check
 * in no item's `covers`. LIMITATION: coverage is syntactic, an item "covers" a check when it names
 * the id; nothing judges whether the work would satisfy it. Pinned by `version-plan.test.ts`.
 */
export function parseVersionPlan(
  raw: unknown,
  premortemChecks: ReadonlyArray<{ id: string }> = [],
): PlanItem[] | null {
  const r = checkVersionPlan(raw, premortemChecks);
  return r.ok ? r.items : null;
}

/** `parseVersionPlan` with the reason: the zod issue paths and messages, a repeated title or the uncovered check ids, clipped to `REASON_MAX`. */
export function checkVersionPlan(
  raw: unknown,
  premortemChecks: ReadonlyArray<{ id: string }> = [],
): { ok: true; items: PlanItem[] } | { ok: false; reason: string } {
  const parsed = PlanSchema.safeParse(raw);
  if (!parsed.success) {
    const issues = parsed.error.issues.slice(0, 3).map((i) => {
      const where = i.path.length === 0 ? 'answer' : i.path.join('.');
      // The regex message would quote `NO_CONTROL`; say what it means instead.
      const what =
        i.code === 'invalid_format'
          ? 'must be one line of plain text'
          : i.message.replace(/^Too /, 'too ');
      return `${where}: ${what}`;
    });
    return { ok: false, reason: oneLine([...new Set(issues)].join('; '), REASON_MAX) };
  }
  const { items } = parsed.data;
  const titles = items.map((i) => i.title.trim().toLowerCase());
  const repeated = titles.find((t, n) => titles.indexOf(t) !== n);
  if (repeated !== undefined) {
    return { ok: false, reason: oneLine(`two items share the title "${repeated}"`, REASON_MAX) };
  }
  const covered = new Set(items.flatMap((i) => i.covers));
  const missing = premortemChecks.filter((c) => !covered.has(c.id)).map((c) => c.id);
  if (missing.length > 0) {
    return {
      ok: false,
      reason: oneLine(`no item covers the premortem check ${missing.join(', ')}`, REASON_MAX),
    };
  }
  return { ok: true, items: items.map((i) => ({ ...i, covers: [...i.covers] })) };
}

/**
 * THE builder of a planner item id, `<prefix><versionId>-<sha12>`. `backlog_items.id` is one primary key
 * across EVERY mission, so the hash covers the mission id: two missions with the same version id and
 * done-when (the same spec hash) derive different ids. Ids written before the mission id was hashed stay
 * as they are; nothing recomputes an id to find a stored row (the planner only writes when its version
 * has no plan item, or no verify item; `isVersionVerifyItem` reads the prefix). Pinned by
 * `version-plan.test.ts` ("two missions with the same version and done-when").
 */
const missionItemId = (
  prefix: string,
  missionId: string,
  versionId: string,
  material: string,
): string => `${prefix}${versionId}-${sha256(`${missionId}\n${material}`).slice(0, 12)}`;

/** Deterministic, so a second host derives the same row: the mission, the spec hash, the position and the title. */
export const planItemId = (
  missionId: string,
  versionId: string,
  specSha256: string,
  index: number,
  title: string,
): string => missionItemId('plan-', missionId, versionId, `${specSha256}\n${index}\n${title}`);

/** The id prefix of a version's verify item (`versionVerifyItemId`). */
const VERIFY_PREFIX = 'vv-';

/**
 * The id of the version's one verify item (plan C1): deterministic from the mission, the version and its
 * spec hash, so a second host derives the same row. Prefix `vv-`, which no other item id has (`planItemId`
 * is `plan-`).
 */
export const versionVerifyItemId = (
  missionId: string,
  versionId: string,
  specSha256: string,
): string => missionItemId(VERIFY_PREFIX, missionId, versionId, specSha256);

/** THE test for a version's verify item: a `plan` item whose id is a `versionVerifyItemId`. */
export const isVersionVerifyItem = (item: Pick<BacklogItem, 'id' | 'sourceKind'>): boolean =>
  item.sourceKind === 'plan' && item.id.startsWith(VERIFY_PREFIX);

/** Most characters of the verify item's body (the backlog body cap). */
const VERIFY_BODY_MAX = 4_000;

/**
 * The verify item's brief, deterministic and written without a model: the version's done-when, the charter's
 * north star and each locked premortem check, as one line (the brief is shown in a backlog row).
 */
export function versionVerifyBody(
  doneWhenMd: string,
  northStar: { metric: string; target: number } | undefined,
  premortemChecks: ReadonlyArray<{ id: string; text: string }>,
): string {
  const parts = [
    'Verification only: do not change product code.',
    `On the current default branch, draft and run checks that prove: ${oneLine(doneWhenMd, 2_000)}.`,
    ...(northStar === undefined
      ? []
      : [`North star: ${oneLine(northStar.metric, 120)} = ${northStar.target}.`]),
    ...(premortemChecks.length === 0
      ? []
      : [
          `Required checks: ${premortemChecks.map((c) => `${oneLine(c.id, 64)} (${oneLine(c.text, 300)})`).join('; ')}.`,
        ]),
    'At least one executable test check.',
  ];
  return parts.join(' ').slice(0, VERIFY_BODY_MAX);
}

const AttemptMarker = z.object({
  plan_attempt: z.string(),
  outcome: z.string(),
  reason: z.string().optional(),
});

export interface MissionPlannerDeps {
  /** Absent: the one-item fallback is written at once. */
  llm?: VersionPlanPort | undefined;
  store: Pick<
    MissionStoreNoUpdate,
    'getMission' | 'listVersions' | 'listBacklog' | 'insertBacklogItem' | 'listEvents' | 'hasEvent'
  >;
  audit: Pick<MissionAudit, 'append'>;
  /** One write transaction on the handle the audit appends to; absent, `fn` just runs. */
  atomic?: <T>(fn: () => T) => T;
  /** `lost()`: the tick's write lock could not be taken again after the draft, so nothing is written. */
  tickLock?: { lost(): boolean } | undefined;
}

export type PlanOutcome =
  | 'exists'
  | 'planned'
  | 'failed'
  | 'fallback'
  | 'not_ready'
  /** The model answered after the mission left `active` or the version's spec changed: nothing is written. */
  | 'discarded'
  /** The planning turn's budget hold was refused (`think_budget_<code>`): no attempt counted, a `plan_budget_wait` fyi. */
  | 'budget_wait';

/** The refusal code in a planning turn's `think_budget_<code>` throw (wiring `createMissionThinkTurn`), or undefined. */
const THINK_BUDGET = /^think_budget_(\w+)/;

/**
 * Turns a locked version's done-when into backlog items (the Think half of Think to Act).
 * `ensure(mission)` acts only on the current version (lowest ordinal not `achieved` or `parked`) once
 * it is `locked` or `in_progress` with a spec, and only while it has no `plan` item. One model call per
 * tick: a valid answer is written as `proposed` items (`sourceKind: 'plan'`, `versionId` set, rank in
 * order, one `backlog_item` event each, in one transaction). A throw or an unparseable answer writes an
 * `fyi` marker `{plan_attempt: <spec sha>, outcome, reason}`; markers are the attempt count, so the cap
 * `MAX_PLAN_ATTEMPTS` holds across ticks and restarts (limitation: no back-off between attempts). A refused
 * planning hold (`think_budget_<code>`) made no model call, so it is no attempt: `budget_wait` and one
 * `plan_budget_wait` fyi per refusal and UTC day (`planningDetail` shows it as a budget wait). With
 * no port or the cap reached it writes ONE item whose body is the version's done-when plus an `fyi`
 * `plan_fallback`. Every written plan, the fallback too, ends with the version's verify item (plan C1:
 * `versionVerifyItemId`, title "Verify <v> on main", body `versionVerifyBody`, `backlog_item` role
 * `version_verify`), and a plan written before it existed gets it on the next call. Adoption is the Act
 * bridge's (`act/plan-adopt.ts`). Pinned by `version-plan.test.ts`.
 */
export class MissionPlanner {
  readonly #deps: MissionPlannerDeps;

  constructor(deps: MissionPlannerDeps) {
    this.#deps = deps;
  }

  async ensure(
    mission: Mission,
    charter?: Pick<MissionCharter, 'north_star'>,
  ): Promise<PlanOutcome> {
    const { store } = this.#deps;
    // A lost, ended or abandoned tick writes nothing, not even the fallback plan and its fyi.
    if (this.#deps.tickLock?.lost() === true) return 'discarded';
    const version = currentVersion(store.listVersions(mission.id));
    if (
      version === undefined ||
      (version.state !== 'locked' && version.state !== 'in_progress') ||
      version.specSha256 === null
    ) {
      return 'not_ready';
    }
    const specSha256 = version.specSha256;
    const events = store.listEvents(mission.id);
    const checks =
      premortemsOf(events, version.versionId)
        .at(-1)
        ?.premortem.checks.map((c) => ({ id: c.id, text: c.text })) ?? [];
    const verify = { northStar: charter?.north_star, checks };
    const planned = store
      .listBacklog(mission.id)
      .filter((i) => i.sourceKind === 'plan' && i.versionId === version.versionId);
    if (planned.length > 0) {
      // A plan written before the verify item existed gets it now, so every version ends on one.
      if (!planned.some(isVersionVerifyItem)) this.#write(mission, version, specSha256, [], verify);
      return 'exists';
    }
    const markers = fyiPayloads(events, AttemptMarker).filter((m) => m.plan_attempt === specSha256);
    const attempts = markers.length;
    const previousRejection = markers.at(-1)?.reason;
    if (this.#deps.llm === undefined || attempts >= MAX_PLAN_ATTEMPTS) {
      this.#write(
        mission,
        version,
        specSha256,
        [
          {
            title: `Build ${version.versionId}`,
            bodyMd: version.doneWhenMd,
            kind: 'code',
            covers: [],
          },
        ],
        verify,
      );
      this.#fyi(mission, version, 'plan_fallback', {
        reason: this.#deps.llm === undefined ? 'no_planner' : 'attempts_exhausted',
      });
      return 'fallback';
    }
    const stateBefore = store.getMission(mission.id)?.state;
    let raw: unknown;
    let threw = false;
    let refusal: string | undefined;
    try {
      raw = await this.#deps.llm.draft({
        missionId: mission.id,
        versionId: version.versionId,
        doneWhenMd: version.doneWhenMd,
        ...(checks.length > 0 ? { premortemChecks: checks } : {}),
        ...(previousRejection === undefined ? {} : { previousRejection }),
      });
    } catch (err) {
      threw = true;
      refusal = THINK_BUDGET.exec(err instanceof Error ? err.message : '')?.[1];
    }
    // The draft may have run with the caller's write lock given back (`outsideTickLock`): the owner
    // can have paused or stopped the mission, or changed the spec, meanwhile. Pinned by `think-stale.test.ts`.
    if (!this.#stillCurrent(mission.id, stateBefore, version.versionId, specSha256)) {
      return 'discarded';
    }
    if (threw && refusal !== undefined) {
      // Finding 4: no model call was made, so this is no attempt: a budget wait, noted once per refusal and UTC day.
      const refId = `plan_budget:${specSha256}:${refusal}:${new Date().toISOString().slice(0, 10)}`;
      if (!store.hasEvent(mission.id, 'fyi', refId)) {
        this.#deps.audit.append({
          missionId: mission.id,
          kind: 'fyi',
          actor: 'system',
          refStore: 'missions',
          refId,
          payload: {
            code: 'plan_budget_wait',
            title: `plan_budget_wait: ${version.versionId} (${refusal})`,
            version_id: version.versionId,
            plan_budget_wait: specSha256,
            refusal,
          },
        });
      }
      return 'budget_wait';
    }
    if (threw) {
      return this.#failed(mission, version, specSha256, 'error', 'the planning turn failed');
    }
    const plan = checkVersionPlan(raw, checks);
    if (!plan.ok) {
      return this.#failed(mission, version, specSha256, 'unparseable', plan.reason);
    }
    this.#write(
      mission,
      version,
      specSha256,
      plan.items.map((p) => ({ ...p, bodyMd: `${p.bodyMd} Check: ${p.check}` })),
      verify,
    );
    return 'planned';
  }

  /** The mission is in the state it was in before the draft, and the version still carries the spec sha and has no plan item. */
  #stillCurrent(
    missionId: string,
    stateBefore: Mission['state'] | undefined,
    versionId: string,
    specSha256: string,
  ): boolean {
    const { store } = this.#deps;
    if (this.#deps.tickLock?.lost() === true) return false;
    if (store.getMission(missionId)?.state !== stateBefore) return false;
    const now = store.listVersions(missionId).find((v) => v.versionId === versionId);
    if (now?.specSha256 !== specSha256) return false;
    if (now.state !== 'locked' && now.state !== 'in_progress') return false;
    return !store
      .listBacklog(missionId)
      .some((i) => i.sourceKind === 'plan' && i.versionId === versionId);
  }

  #failed(
    mission: Mission,
    version: MissionVersion,
    specSha256: string,
    outcome: 'error' | 'unparseable',
    reason: string,
  ): PlanOutcome {
    this.#fyi(mission, version, 'plan_attempt', { plan_attempt: specSha256, outcome, reason });
    return 'failed';
  }

  #fyi(
    mission: Mission,
    version: MissionVersion,
    code: string,
    extra: Record<string, unknown>,
  ): void {
    this.#deps.audit.append({
      missionId: mission.id,
      kind: 'fyi',
      actor: 'system',
      refStore: 'missions',
      refId: version.versionId,
      payload: {
        code,
        title: `${code}: ${version.versionId}`,
        version_id: version.versionId,
        ...extra,
      },
    });
  }

  #write(
    mission: Mission,
    version: MissionVersion,
    specSha256: string,
    plan: Array<Pick<PlanItem, 'title' | 'bodyMd' | 'kind' | 'covers'>>,
    verify: {
      northStar: { metric: string; target: number } | undefined;
      checks: ReadonlyArray<{ id: string; text: string }>;
    },
  ): void {
    const { store, audit } = this.#deps;
    const run = this.#deps.atomic ?? (<T>(fn: () => T): T => fn());
    const base = store.listBacklog(mission.id).reduce((max, i) => Math.max(max, i.rank), 0);
    // The build items, then ALWAYS the one deterministic verify item last (plan C1): no model writes it.
    const rows = [
      ...plan.map((p, index) => ({
        ...p,
        id: planItemId(mission.id, version.versionId, specSha256, index, p.title),
        role: undefined,
      })),
      {
        id: versionVerifyItemId(mission.id, version.versionId, specSha256),
        title: `Verify ${version.versionId} on main`,
        bodyMd: versionVerifyBody(version.doneWhenMd, verify.northStar, verify.checks),
        kind: 'code' as const,
        covers: verify.checks.map((c) => c.id),
        role: 'version_verify' as const,
      },
    ];
    run(() => {
      rows.forEach((p, index) => {
        const { id } = p;
        if (!store.listBacklog(mission.id).some((i) => i.id === id)) {
          try {
            store.insertBacklogItem({
              id,
              missionId: mission.id,
              versionId: version.versionId,
              sourceKind: 'plan',
              sourceRef: version.versionId,
              title: p.title,
              bodyMd: p.bodyMd,
              kind: p.kind,
              rank: base + index + 1,
            });
          } catch (err) {
            // The tick's blocked line shows this message: name the item a store constraint refused.
            const why = err instanceof Error ? err.message : String(err);
            throw new Error(`saving plan item ${id} failed: ${why}`, { cause: err });
          }
        }
        if (!store.hasEvent(mission.id, 'backlog_item', id)) {
          audit.append({
            missionId: mission.id,
            kind: 'backlog_item',
            actor: 'system',
            refStore: 'missions',
            refId: id,
            payload: {
              backlogItemId: id,
              sourceKind: 'plan',
              sourceRef: version.versionId,
              covers: p.covers,
              ...(p.role !== undefined ? { role: p.role } : {}),
            },
          });
        }
      });
    });
  }
}
