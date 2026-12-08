import type { MissionCharterService } from '@ethosagent/mission-runner';
import type {
  Constitution,
  CriterionResult,
  EvidenceRow,
  Goal,
  GoalAttempt,
  GoalStore,
  MissionBudgetCaps,
} from '@ethosagent/types';
import { capsOf } from './compose-missions-act';
import type { MissionsReadView } from './compose-missions-types';

// `MissionsRuntime.liveOf` is built beside the export extras (both read the view and the goal store).
export { liveOfRuntime } from './compose-missions-live';

// What `ethos missions export` (version 2) adds to the rows the read view already holds
// (reservations, wakeups): the mission's effective caps and the goal attempts behind its backlog
// items. Reads only. Limitation: LLM usage rows per tick are not exported, because the usage ledger
// (`SQLiteUsageLedger`) has no read by session key; `scripts/compare-mission-runs.mjs` says
// "not in export" for them.

/** The goal store's reads the export and the live view need (`SQLiteGoalStore` implements all of them). */
export interface MissionGoalAudit {
  get(id: string): (Pick<Goal, 'status'> & Partial<Pick<Goal, 'errorText'>>) | null;
  getAttempts(goalId: string): GoalAttempt[];
  listEvidence(goalId: string): EvidenceRow[];
  /** The newest structural event (`MissionsRuntime.liveOf`); absent, the live view shows no attempt number. */
  latestEventOf?: GoalStore['latestEventOf'];
}

export interface MissionExportCheck {
  id: string;
  status: 'pass' | 'fail' | 'contested' | 'unverifiable' | null;
  method: string | null;
  judges: Array<{ alias: string; family: string; met: boolean | null; score: number | null }>;
}

export interface MissionExportAttempt {
  id: string;
  n: number;
  startedAt: string;
  completedAt: string | null;
  costUsd: number | null;
  score: number | null;
  checks: MissionExportCheck[];
}

export interface MissionExportEvidence {
  id: string;
  attemptN: number | null;
  criterionId: string | null;
  kind: string;
  producer: string;
  contentSha256: string;
  mime: string;
  bytes: number;
  createdAt: string;
  purged: boolean;
}

export interface MissionExportGoal {
  goalId: string;
  itemId: string;
  status: string;
  attempts: MissionExportAttempt[];
  evidence: MissionExportEvidence[];
}

export interface MissionExportExtras {
  caps: MissionBudgetCaps;
  /** Empty when no backlog item has a goal; null when some do and the goal store cannot be read. */
  goals: MissionExportGoal[] | null;
}

export interface MissionExportDeps {
  view: Pick<MissionsReadView, 'listBacklog'>;
  charters: Pick<MissionCharterService, 'load'>;
  constitution: () => Promise<Constitution>;
  /** Opens the goal store reads; undefined when there is no goal store to read. Called only when an item has a goal. */
  goals: () => Promise<MissionGoalAudit | undefined>;
}

const iso = (ms: number): string => new Date(ms).toISOString();

function checkOf(c: CriterionResult): MissionExportCheck {
  const status = c.status ?? (c.pass === true ? 'pass' : c.pass === false ? 'fail' : null);
  return {
    id: c.id,
    status,
    method: c.method ?? null,
    judges: (c.judges ?? []).map((j) => ({
      alias: j.alias,
      family: j.family,
      met: j.met,
      score: j.score,
    })),
  };
}

function goalOf(itemId: string, goalId: string, audit: MissionGoalAudit): MissionExportGoal {
  return {
    goalId,
    itemId,
    status: audit.get(goalId)?.status ?? 'unknown',
    attempts: audit.getAttempts(goalId).map((a) => ({
      id: a.id,
      n: a.n,
      startedAt: iso(a.startedAt),
      completedAt: a.completedAt === null ? null : iso(a.completedAt),
      costUsd: a.costUsd,
      score: a.verdict?.score ?? null,
      checks: (a.verdict?.perCriterion ?? []).map(checkOf),
    })),
    evidence: audit.listEvidence(goalId).map((e) => ({
      id: e.id,
      attemptN: e.attemptN,
      criterionId: e.criterionId,
      kind: e.kind,
      producer: e.producer,
      contentSha256: e.contentSha256,
      mime: e.mime,
      bytes: e.bytes,
      createdAt: iso(e.createdAt),
      purged: e.purgedAt !== null,
    })),
  };
}

/**
 * `MissionsRuntime.exportExtras` over the runtime's own entry-point guard: `null` while missions are
 * off and no ledger exists (`inert`), like `open()`'s empty view.
 */
export function exportExtrasOf(
  guarded: <T>(fn: () => Promise<T>) => Promise<T>,
  inert: () => Promise<boolean>,
  build: () => Pick<MissionExportDeps, 'view' | 'charters'>,
  constitution: MissionExportDeps['constitution'],
  goals: MissionExportDeps['goals'] | undefined,
): (missionId: string) => Promise<MissionExportExtras | null> {
  return (missionId) =>
    guarded(async () => {
      if (await inert()) return null;
      const { view, charters } = build();
      return missionExportExtras(missionId, {
        view,
        charters,
        constitution,
        goals: goals ?? (async () => undefined),
      });
    });
}

/** The caps (`capsOf`, the one the budget reads) and the goal audit of one mission. */
export async function missionExportExtras(
  missionId: string,
  d: MissionExportDeps,
): Promise<MissionExportExtras> {
  const caps = await capsOf(d.charters, d.constitution, missionId);
  const linked = d.view
    .listBacklog(missionId)
    .flatMap((i) => (i.goalId === null ? [] : [{ itemId: i.id, goalId: i.goalId }]));
  if (linked.length === 0) return { caps, goals: [] };
  const audit = await d.goals();
  if (audit === undefined) return { caps, goals: null };
  return { caps, goals: linked.map((l) => goalOf(l.itemId, l.goalId, audit)) };
}
