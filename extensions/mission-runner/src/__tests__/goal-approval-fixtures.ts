// Shared rig for the `MissionGoalApprover` tests (goal-approval-yolo.test.ts, goal-review-policy.test.ts).

import type { Constitution } from '@ethosagent/types';
import {
  type GoalApprovalPort,
  type GoalReviewFacts,
  MissionGoalApprover,
} from '../act/goal-approval';
import type { MissionAudit } from '../tell/audit';

export const OPEN = { missions: { allowYolo: true } } as unknown as Constitution;
export const CLOSED = { missions: { allowYolo: false } } as unknown as Constitution;

type Result = Awaited<ReturnType<GoalApprovalPort['approveParked']>>;
type PortResult = { ok: true } | { ok: false; code: string };

export function rig(
  o: {
    mode?: 'yolo' | 'standard';
    constitution?: Constitution;
    results?: Record<string, Result>;
    items?: Array<{ id: string; state: string; goalId: string | null }>;
    reviewOf?: NonNullable<GoalApprovalPort['reviewOf']>;
    decideResult?: PortResult;
    /** Present: the port can reject a draft (`checks_redraft`); its answer. */
    rejectResult?: PortResult;
  } = {},
) {
  const approved: string[] = [];
  const decided: Array<{ goalId: string; kind: string; note: string }> = [];
  const rejected: Array<{ goalId: string; note: string }> = [];
  const decisionRefs: string[] = [];
  const decisions: Array<Record<string, unknown>> = [];
  const events: Array<{ kind: string; refId?: string; payload: Record<string, unknown> }> = [];
  const approver = new MissionGoalApprover({
    view: {
      listBacklog: () =>
        (o.items ?? [{ id: 'p1', state: 'in_goal', goalId: 'g1' }]).map((i) => ({
          sourceKind: 'plan',
          ...i,
        })) as never,
      hasEvent: (_m, kind, refId) =>
        (kind === 'decision' && decisionRefs.includes(refId)) ||
        events.some((e) => e.kind === kind && e.refId === refId),
    },
    constitution: async () => o.constitution ?? OPEN,
    audit: {
      append: (e: {
        kind: string;
        actor: string;
        refId?: string;
        payload: Record<string, unknown>;
      }) => {
        if (e.kind === 'decision') {
          decisions.push({ actor: e.actor, ...e.payload });
          if (e.refId) decisionRefs.push(e.refId);
        } else events.push(e);
        return {} as never;
      },
    } as unknown as Pick<MissionAudit, 'append'>,
    port: {
      approveParked: async (goalId) => {
        approved.push(goalId);
        return o.results?.[goalId] ?? { ok: true, tier: 'T2' };
      },
      ...(o.reviewOf ? { reviewOf: o.reviewOf } : {}),
      decideReview: async (goalId, kind, note) => {
        decided.push({ goalId, kind, note });
        return o.decideResult ?? { ok: true };
      },
      ...(o.rejectResult
        ? {
            rejectParked: async (goalId: string, note: string) => {
              rejected.push({ goalId, note });
              return o.rejectResult ?? { ok: true };
            },
          }
        : {}),
    },
  });
  const run = () => approver.approveParked({ id: 'm1', mode: o.mode ?? 'yolo' } as never);
  return { run, approver, approved, decided, rejected, decisions, events };
}

/** Review facts; the default verdict is landable: every check passed, one strong, nothing flagged, score 1. */
export function review(
  o: {
    score?: number;
    flags?: readonly string[];
    tampered?: boolean;
    strongChecks?: number;
    checks?: number;
    checksPassed?: number;
    checksFailed?: number;
    rubricFail?: number;
    rubricUnsettled?: number;
    rubricUnjudged?: number;
    missingOutcome?: boolean;
    scoreJudged?: number;
    infraFlags?: readonly string[];
    lockedTestsUnseen?: boolean;
    attributionUnknown?: boolean;
    baselineMismatch?: boolean;
    gaps?: readonly string[];
    used?: number;
    max?: number;
    reason?: string;
    sandboxed?: boolean;
  } = {},
): GoalReviewFacts & { verdict: NonNullable<GoalReviewFacts['verdict']> } {
  const checks = o.checks ?? 2;
  const checksPassed = o.checksPassed ?? checks;
  const unjudged = o.rubricUnjudged ?? 0;
  return {
    reason: o.reason ?? 'contested rubric item r1',
    verdict: {
      score: o.score ?? 1,
      threshold: 0.8,
      flags: [...(o.flags ?? [])],
      tampered: o.tampered ?? false,
      strongChecks: o.strongChecks ?? 1,
      checks,
      checksPassed,
      checksFailed: o.checksFailed ?? 0,
      checksAllPass: checks > 0 && checksPassed === checks,
      rubricFail: o.rubricFail ?? 0,
      rubricUnsettled: o.rubricUnsettled ?? 0,
      rubricUnjudged: unjudged,
      missingOutcome: o.missingOutcome ?? false,
      scoreJudged: o.scoreJudged ?? 1,
      infraFlags: [...(o.infraFlags ?? [])],
      lockedTestsUnseen: o.lockedTestsUnseen ?? false,
      attributionUnknown: o.attributionUnknown ?? false,
      baselineMismatch: o.baselineMismatch ?? false,
      rubricUnjudgedIds: Array.from({ length: unjudged }, (_, i) => `r${i + 1}`),
      gaps: [...(o.gaps ?? [])],
    },
    attemptsUsed: o.used ?? 1,
    maxAttempts: o.max ?? 3,
    ...(o.sandboxed === undefined ? {} : { sandboxed: o.sandboxed }),
  };
}
