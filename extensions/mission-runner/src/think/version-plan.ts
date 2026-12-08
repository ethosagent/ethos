import type { Mission, MissionStoreNoUpdate, MissionVersion } from '@ethosagent/types';
import { z } from 'zod';
import { currentVersion } from '../current-version';
import { sha256 } from '../sha256';
import type { MissionAudit } from '../tell/audit';
import { fyiPayloads, Text } from './model-text';
import { premortemsOf } from './premortem';

/** Most items one version plan holds; a longer answer is refused whole. */
export const MAX_PLAN_ITEMS = 8;
/** Most model attempts per version spec; past it the one-item fallback is written. */
export const MAX_PLAN_ATTEMPTS = 3;

// Model text carries no control character or line separator (`Text`, `./model-text`): a plan item is
// shown to the owner and handed to a coding goal, so a newline must not forge a line such as "Check:".
const PlanSchema = z.object({
  items: z
    .array(
      z.object({
        title: Text(120),
        // Room for a prescriptive brief (Builds on, Before you start, Steps, Done when) on one line.
        bodyMd: Text(4000),
        check: Text(300),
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
}

/**
 * The LLM behind the plan. The answer is untrusted data: `parseVersionPlan` is the only reader, so a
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
  const parsed = PlanSchema.safeParse(raw);
  if (!parsed.success) return null;
  const { items } = parsed.data;
  const titles = items.map((i) => i.title.trim().toLowerCase());
  if (new Set(titles).size !== titles.length) return null;
  const covered = new Set(items.flatMap((i) => i.covers));
  if (premortemChecks.some((c) => !covered.has(c.id))) return null;
  return items.map((i) => ({ ...i, covers: [...i.covers] }));
}

/** Deterministic, so a second host derives the same row: the spec hash, the position and the title. */
export const planItemId = (
  versionId: string,
  specSha256: string,
  index: number,
  title: string,
): string => `plan-${versionId}-${sha256(`${specSha256}\n${index}\n${title}`).slice(0, 12)}`;

const AttemptMarker = z.object({ plan_attempt: z.string(), outcome: z.string() });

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
  | 'discarded';

/**
 * Turns a locked version's done-when into backlog items (the Think half of Think to Act).
 * `ensure(mission)` acts only on the current version (lowest ordinal not `achieved` or `parked`) once
 * it is `locked` or `in_progress` with a spec, and only while it has no `plan` item. One model call per
 * tick: a valid answer is written as `proposed` items (`sourceKind: 'plan'`, `versionId` set, rank in
 * order, one `backlog_item` event each, in one transaction). A throw or an unparseable answer writes an
 * `fyi` marker `{plan_attempt: <spec sha>, outcome}`; markers are the attempt count, so the cap
 * `MAX_PLAN_ATTEMPTS` holds across ticks and restarts (limitation: no back-off between attempts). With
 * no port or the cap reached it writes ONE item whose body is the version's done-when plus an `fyi`
 * `plan_fallback`. Adoption is the Act bridge's (`act/plan-adopt.ts`). Pinned by `version-plan.test.ts`.
 */
export class MissionPlanner {
  readonly #deps: MissionPlannerDeps;

  constructor(deps: MissionPlannerDeps) {
    this.#deps = deps;
  }

  async ensure(mission: Mission): Promise<PlanOutcome> {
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
    const has = store
      .listBacklog(mission.id)
      .some((i) => i.sourceKind === 'plan' && i.versionId === version.versionId);
    if (has) return 'exists';
    const specSha256 = version.specSha256;
    const events = store.listEvents(mission.id);
    const attempts = fyiPayloads(events, AttemptMarker).filter(
      (m) => m.plan_attempt === specSha256,
    ).length;
    if (this.#deps.llm === undefined || attempts >= MAX_PLAN_ATTEMPTS) {
      this.#write(mission, version, specSha256, [
        {
          title: `Build ${version.versionId}`,
          bodyMd: version.doneWhenMd,
          kind: 'code',
          covers: [],
        },
      ]);
      this.#fyi(mission, version, 'plan_fallback', {
        reason: this.#deps.llm === undefined ? 'no_planner' : 'attempts_exhausted',
      });
      return 'fallback';
    }
    const checks =
      premortemsOf(events, version.versionId)
        .at(-1)
        ?.premortem.checks.map((c) => ({ id: c.id, text: c.text })) ?? [];
    const stateBefore = store.getMission(mission.id)?.state;
    let raw: unknown;
    let threw = false;
    try {
      raw = await this.#deps.llm.draft({
        missionId: mission.id,
        versionId: version.versionId,
        doneWhenMd: version.doneWhenMd,
        ...(checks.length > 0 ? { premortemChecks: checks } : {}),
      });
    } catch {
      threw = true;
    }
    // The draft may have run with the caller's write lock given back (`outsideTickLock`): the owner
    // can have paused or stopped the mission, or changed the spec, meanwhile. Pinned by `think-stale.test.ts`.
    if (!this.#stillCurrent(mission.id, stateBefore, version.versionId, specSha256)) {
      return 'discarded';
    }
    if (threw) return this.#failed(mission, version, specSha256, 'error');
    const plan = parseVersionPlan(raw, checks);
    if (plan === null) return this.#failed(mission, version, specSha256, 'unparseable');
    this.#write(
      mission,
      version,
      specSha256,
      plan.map((p) => ({ ...p, bodyMd: `${p.bodyMd} Check: ${p.check}` })),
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
  ): PlanOutcome {
    this.#fyi(mission, version, 'plan_attempt', { plan_attempt: specSha256, outcome });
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
  ): void {
    const { store, audit } = this.#deps;
    const run = this.#deps.atomic ?? (<T>(fn: () => T): T => fn());
    const base = store.listBacklog(mission.id).reduce((max, i) => Math.max(max, i.rank), 0);
    run(() => {
      plan.forEach((p, index) => {
        const id = planItemId(version.versionId, specSha256, index, p.title);
        if (!store.listBacklog(mission.id).some((i) => i.id === id)) {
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
            },
          });
        }
      });
    });
  }
}
