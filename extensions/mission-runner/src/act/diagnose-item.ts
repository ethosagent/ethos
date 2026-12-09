import { redactString } from '@ethosagent/safety-redact';
import type { BacklogItem, Mission, MissionCharter, MissionEvent } from '@ethosagent/types';
import type { MissionAudit } from '../tell/audit';
import { lastGoalError } from '../tell/blocked';
import type { AskInput } from '../tell/questions';
import { oneLine } from '../think/model-text';
import { isVersionVerifyItem } from '../think/version-plan';
import { CHECK_SETUP_RULE, type CheckSetup, checkSetupOf } from './check-setup';
import {
  classifyFailure,
  type Diagnosis,
  diagnosesOf,
  diagnosisRef,
  ethosBugSentence,
  GAP_MAX,
  GAPS_KEPT,
  ownerPausedIn,
  type StoredDiagnosis,
} from './diagnose';
import { environmentFix } from './diagnose-environment';
import { buildEvidencePack, type DiagnoseReads } from './diagnose-evidence';
import { type DiagnoseModel, modelDiagnosis } from './diagnose-model';
import { ownAbandonedGoal } from './goal-ended';

/**
 * What a diagnosis needs: the goal reads (read only), the question service's `ask` (under YOLO an FYI that
 * never waits, in standard mode an owner question), and the mission's extra redaction patterns.
 */
export interface DiagnoseDeps {
  reads: DiagnoseReads;
  ask: (input: AskInput) => Promise<unknown>;
  redactPatterns?: string[];
  /**
   * The model fallback (plan D2, `modelDiagnosis`), read per diagnosis: wiring binds it after the Think parts
   * exist (`bindDiagnoseModel`). Absent or `undefined`: no model call, an unmatched failure stays `unknown`.
   */
  model?: () => DiagnoseModel | undefined;
}

/**
 * Classifies the goal behind the failed `item` and appends its `item_diagnosed` event (actor `mission:auto`,
 * `via` `mission_yolo` under YOLO, `refId` `diagnose:<item>:<goal>`), payload `{ item_id, goal_id, cause, rule,
 * evidence_excerpt, action, fix?, ethos_bug, summary, counted, split? }`. The excerpt is redacted by the pack and
 * clipped (`EXCERPT_MAX`). When no rule matched, the model fallback is asked (`modelDiagnosis`: budget held
 * first, its answer zod-parsed, rule `model`); a refused hold, a throw or a bad answer keeps `unknown`
 * (`model_note` says why). An `environment` cause gets the exact fix for the mission's charter
 * (`environmentFix`). Returns what it stored, or null when the tick's lock was lost during the model call
 * (nothing written). Pinned by `diagnose-item.test.ts` and `diagnose-model.test.ts`.
 */
export async function writeDiagnosis(
  deps: { diagnose: DiagnoseDeps; audit: Pick<MissionAudit, 'append'> },
  mission: Pick<Mission, 'id'>,
  item: Pick<BacklogItem, 'id' | 'goalId' | 'title' | 'bodyMd' | 'sourceKind'>,
  events: readonly MissionEvent[],
  yolo: boolean,
  charter?: Pick<MissionCharter, 'grant' | 'workspace'>,
): Promise<StoredDiagnosis | null> {
  const goalId = item.goalId ?? 'none';
  const pack = buildEvidencePack(deps.diagnose.reads, goalId, deps.diagnose.redactPatterns);
  const paused =
    pack.window !== undefined && ownerPausedIn(events, pack.window.from, pack.window.to);
  // The error the mission itself recorded on the goal's end (a seed failure never reaches the goal store).
  const ended = lastGoalError(events, item.id);
  const signals =
    ended === undefined
      ? pack.signals
      : [
          ...pack.signals,
          {
            kind: 'error' as const,
            ...(ended.startsWith('mission_seed_failed') ? { code: 'mission_seed_failed' } : {}),
            text: redactString(ended, deps.diagnose.redactPatterns),
            at: Number.MAX_SAFE_INTEGER,
          },
        ];
  const gaps = verdictGaps(deps.diagnose, goalId);
  const ruled = classifyFailure({
    signals,
    interrupted: pack.restarted || paused,
    previous: diagnosesOf(events, item.id).map((x) => x.rule),
    // Finding 7: only YOLO moves the mission's own leftovers (`strandLeftovers` in wiring); standard mode keeps the fix.
    ownSeedLeftovers: yolo && ownAbandonedGoal(events, goalId),
    failingChecks: gaps,
    // Read unclipped: a stored gap is cut at `GAP_MAX`, before the output tail that shows the refusal.
    ...withSetup(checkSetupOf(deps.diagnose.reads, goalId, deps.diagnose.redactPatterns)),
  });
  // A version's verify item is never split (plan C2 answers it with fix items instead).
  const splittable = !isVersionVerifyItem(item);
  let d: Diagnosis = ruled;
  if (ruled.action === 'split' && !splittable) {
    const { split: _dropped, ...rest } = ruled;
    d = { ...rest, action: 'retry' };
  }
  let modelNote: string | undefined;
  const model = ruled.cause === 'unknown' ? deps.diagnose.model?.() : undefined;
  if (model !== undefined) {
    const outcome = await modelDiagnosis(
      model,
      {
        missionId: mission.id,
        itemId: item.id,
        goalId,
        title: item.title,
        bodyMd: item.bodyMd,
        evidence: pack.text,
      },
      { splittable, redactPatterns: deps.diagnose.redactPatterns },
    );
    if (outcome.kind === 'lost') return null;
    if (outcome.kind === 'answered') d = { ...outcome.verdict, counted: true, excerpt: d.excerpt };
    else modelNote = outcome.reason;
  }
  const envFix = d.cause === 'environment' ? environmentFix(d, charter) : undefined;
  const fix = envFix ?? d.fix;
  const stored: StoredDiagnosis = {
    item_id: item.id,
    goal_id: goalId,
    cause: d.cause,
    rule: d.rule,
    summary: d.summary,
    evidence_excerpt: d.excerpt,
    action: d.action,
    ...(fix !== undefined ? { fix } : {}),
    ethos_bug: d.ethosBug,
    counted: d.counted,
    ...(d.action === 'split' && d.split !== undefined ? { split: d.split } : {}),
    ...(gaps.length > 0 ? { gaps } : {}),
  };
  deps.audit.append({
    missionId: mission.id,
    kind: 'item_diagnosed',
    actor: 'mission:auto',
    refStore: 'missions',
    refId: diagnosisRef(item.id, goalId),
    payload: {
      ...stored,
      ...(modelNote !== undefined ? { model_note: modelNote } : {}),
      ...(yolo ? { via: 'mission_yolo' } : {}),
    },
  });
  return stored;
}

const withSetup = (s: CheckSetup | undefined) => (s === undefined ? {} : { checkSetup: s });

/**
 * The goal's newest judged verdict's failing checks (`pass: false` or `status: 'fail'`), each `<id>: <gap>` as the
 * verifier wrote it, redacted with the mission's patterns, one line, at most `GAPS_KEPT` of `GAP_MAX` characters.
 * Empty without per-check verdicts (`reads.attempts` absent or no verdict). Read only.
 */
export function verdictGaps(d: Pick<DiagnoseDeps, 'reads' | 'redactPatterns'>, goalId: string) {
  const verdict = [...(d.reads.attempts?.(goalId) ?? [])]
    .reverse()
    .find((a) => a.verdict !== null)?.verdict;
  return (verdict?.perCriterion ?? [])
    .filter((c) => c.pass === false || c.status === 'fail')
    .slice(0, GAPS_KEPT)
    .map((c) =>
      oneLine(redactString(`${c.id}: ${c.gap ?? 'the check failed'}`, d.redactPatterns), GAP_MAX),
    );
}

/** The labels of a diagnosis question's options: index 0 does the action, index 1 leaves the item failed. */
export const DIAGNOSIS_OPTIONS: Readonly<Record<'retry' | 'park' | 'split', string>> = {
  retry: 'Retry with the fix',
  park: 'Park it as an Ethos bug',
  split: 'Split it into smaller items',
};

/**
 * Tells the owner about a diagnosis through `ask` (`MissionDecisionService.ask`, the existing MissionNotify
 * path). Under YOLO only an Ethos bug is sent, as an FYI at once (never a question): the loud alert. In
 * standard mode a `retry`, `park` or `split` action (a rule's or the model's, `rule: 'model'`) is an owner
 * question keyed `diagnose:<item>:<goal>` with the action as the recommended option (`retryFailedItems` acts on
 * the owner's answer). A `block` is shown by `BlockedTracker` instead. Never throws: the diagnosis is stored
 * either way.
 */
export async function tellDiagnosis(
  deps: { diagnose: DiagnoseDeps },
  mission: Pick<Mission, 'id'>,
  item: Pick<BacklogItem, 'title'>,
  d: StoredDiagnosis,
  yolo: boolean,
): Promise<void> {
  if (d.action === 'block' || (yolo && !d.ethos_bug)) return;
  // A check setup failure is redrafted, never parked: under YOLO the feed's `item_diagnosed` row is the alert.
  if (yolo && d.rule === CHECK_SETUP_RULE) return;
  const key = diagnosisRef(d.item_id, d.goal_id);
  const failed = `${item.title} failed because ${d.summary}. Goal: /goals/${d.goal_id}. Evidence: ${d.evidence_excerpt}.`;
  const text = d.ethos_bug
    ? `${item.title}: ${ethosBugSentence(d.summary, d.goal_id, d.evidence_excerpt)}`
    : d.action === 'split'
      ? `${failed} Recommended: split it into ${(d.split ?? []).map((p) => `"${p.title}"`).join(', ')}.`
      : `${failed} Recommended: retry it with this fix: ${d.fix ?? 'none'}.`;
  const options = yolo
    ? [{ label: 'Parked until you retry it' }]
    : [{ label: DIAGNOSIS_OPTIONS[d.action] }, { label: 'Leave it failed' }];
  try {
    await deps.diagnose.ask({ missionId: mission.id, text, options, recommended: 0, key });
  } catch {
    // Best effort: the diagnosis and the park are stored, and `BlockedTracker` shows them.
  }
}
