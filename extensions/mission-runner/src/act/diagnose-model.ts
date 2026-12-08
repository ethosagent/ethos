import { redactString } from '@ethosagent/safety-redact';
import { z } from 'zod';
import { oneLine } from '../think/model-text';
import type { MissionBudget } from './budget';
import {
  type Diagnosis,
  type DiagnosisAction,
  type DiagnosisCause,
  ETHOS_BUG_FIX,
  MAX_SPLIT,
  SPLIT_BODY_MAX,
  SPLIT_TITLE_MAX,
  type SplitPart,
} from './diagnose';

// The model fallback of a failed item's diagnosis (plan D2): asked ONLY when no rule matched (`classifyFailure`
// gave `unknown`). Before the call a hold of `DIAGNOSE_RESERVE_USD` is reserved through `MissionBudget.reserve`;
// a refused hold means no model call. The answer is untrusted data: `DiagnoseAnswer` (zod) is its only reader,
// every text is redacted and clipped to one line, unknown keys (an `action` the model names) are dropped, and the
// action comes from the cause through `MODEL_ACTIONS`, never from the model. A refused hold, a throw or an answer
// that is not the shape keeps the rule's `unknown` (block with the evidence). Pinned by `diagnose-model.test.ts`.

/** What one model diagnosis holds against the mission's budget before the call. */
export const DIAGNOSE_RESERVE_USD = 0.05;
/** A diagnosis hold that is never settled stops counting after this long. */
const DIAGNOSE_HOLD_TTL_MS = 15 * 60_000;
const SUMMARY_MAX = 300;
const FIX_MAX = 300;

/** What the model is shown: the item and its goal's evidence pack (already redacted, ≤ 8 KB). */
export interface DiagnoseModelInput {
  missionId: string;
  itemId: string;
  goalId: string;
  title: string;
  bodyMd: string;
  /** `EvidencePack.text`. */
  evidence: string;
}

/**
 * The model behind the fallback (wiring: `createMissionDiagnoseTurn` in packages/wiring). It does NOT hold
 * budget itself (the caller reserved) and reports what the call cost so the hold is settled. `answer` is
 * untrusted: `parseDiagnoseAnswer` is its only reader.
 */
export interface DiagnosePort {
  diagnose(input: DiagnoseModelInput): Promise<{ answer: unknown; costUsd: number }>;
}

export interface DiagnoseModel {
  port: DiagnosePort;
  budget: Pick<MissionBudget, 'reserve' | 'settle' | 'release'>;
  /** `lost()`: the tick's write lock could not be taken again after the call, so nothing is written. */
  tickLock?: { lost(): boolean };
}

const DiagnoseAnswer = z.object({
  cause: z.enum(['spec', 'environment', 'agent_code', 'ethos_bug', 'unknown']),
  summary: z.string().min(1).max(4_000),
  fix: z.string().min(1).max(4_000),
  split: z
    .array(z.object({ title: z.string().min(1).max(1_000), body: z.string().min(1).max(8_000) }))
    .min(1)
    .max(MAX_SPLIT)
    .optional(),
});

/** The one action each cause may take (plan D1's table); the model never picks it. */
const MODEL_ACTIONS: Readonly<Record<DiagnosisCause, DiagnosisAction>> = {
  ethos_bug: 'park',
  environment: 'block',
  agent_code: 'retry',
  spec: 'retry',
  unknown: 'block',
};

export type ModelVerdict = Omit<Diagnosis, 'excerpt' | 'counted'>;

/**
 * The verdict a model answer stands for, or `undefined` when `raw` is not the shape. `splittable` false (a
 * version's verify item) drops any split: a `spec` answer then retries with the fix. Pure.
 */
export function parseDiagnoseAnswer(
  raw: unknown,
  opts: { splittable: boolean; redactPatterns?: string[] | undefined },
): ModelVerdict | undefined {
  const parsed = DiagnoseAnswer.safeParse(raw);
  if (!parsed.success) return undefined;
  const a = parsed.data;
  const clean = (s: string, max: number): string =>
    oneLine(redactString(s, opts.redactPatterns), max);
  const split: SplitPart[] | undefined =
    a.cause === 'spec' && opts.splittable && a.split !== undefined
      ? a.split.map((p) => ({
          title: clean(p.title, SPLIT_TITLE_MAX),
          body: clean(p.body, SPLIT_BODY_MAX),
        }))
      : undefined;
  return {
    cause: a.cause,
    rule: 'model',
    summary: clean(a.summary, SUMMARY_MAX),
    fix: a.cause === 'ethos_bug' ? ETHOS_BUG_FIX : clean(a.fix, FIX_MAX),
    action: split !== undefined ? 'split' : MODEL_ACTIONS[a.cause],
    ethosBug: a.cause === 'ethos_bug',
    ...(split !== undefined ? { split } : {}),
  };
}

export type ModelOutcome =
  | { kind: 'answered'; verdict: ModelVerdict }
  /** No verdict: `reason` is `budget_<code>`, `model_failed` or `unparseable`. The rule's `unknown` stands. */
  | { kind: 'none'; reason: string }
  /** The tick's lock was lost during the call: the caller writes nothing. */
  | { kind: 'lost' };

/**
 * One model diagnosis: reserve `DIAGNOSE_RESERVE_USD` (actor `mission:auto`), call the port, settle what it cost
 * (release when it cost nothing or threw), parse. A refused hold returns before any call.
 */
export async function modelDiagnosis(
  model: DiagnoseModel,
  input: DiagnoseModelInput,
  opts: { splittable: boolean; redactPatterns?: string[] | undefined },
): Promise<ModelOutcome> {
  const held = await model.budget.reserve({
    missionId: input.missionId,
    actor: 'mission:auto',
    usd: DIAGNOSE_RESERVE_USD,
    ttlMs: DIAGNOSE_HOLD_TTL_MS,
  });
  if (!held.ok) return { kind: 'none', reason: `budget_${held.code}` };
  const holdId = held.reservation.id;
  let reply: { answer: unknown; costUsd: number };
  try {
    reply = await model.port.diagnose(input);
  } catch {
    // Without the lock nothing is written: the hold expires on its TTL.
    if (model.tickLock?.lost() === true) return { kind: 'lost' };
    model.budget.release(holdId, 'mission:auto');
    return { kind: 'none', reason: 'model_failed' };
  }
  if (model.tickLock?.lost() === true) return { kind: 'lost' };
  const cost = Number.isFinite(reply.costUsd) && reply.costUsd > 0 ? reply.costUsd : 0;
  if (cost > 0) model.budget.settle(holdId, cost, 'mission:auto');
  else model.budget.release(holdId, 'mission:auto');
  const verdict = parseDiagnoseAnswer(reply.answer, opts);
  return verdict === undefined
    ? { kind: 'none', reason: 'unparseable' }
    : { kind: 'answered', verdict };
}
