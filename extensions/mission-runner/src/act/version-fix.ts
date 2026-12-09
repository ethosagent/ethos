import { redactString } from '@ethosagent/safety-redact';
import type { BacklogItem, Mission, MissionEvent, MissionStoreNoUpdate } from '@ethosagent/types';
import { missionActor } from '../actor';
import { payloadOf } from '../event-payload';
import { sha256 } from '../sha256';
import type { MissionStateMachine } from '../state-machine';
import type { MissionAudit } from '../tell/audit';
import { oneLine } from '../think/model-text';
import { buildEvidencePack } from './diagnose-evidence';
import type { DiagnoseDeps } from './diagnose-item';

// A version's verify goal failed (plan C2): each failing check becomes a fix item placed before the verify
// item, and the verify item goes back to `adopted`, so it runs again once the fixes are done (the bridge's
// `othersFinished` gate). The verify goal never patches the product itself (`maxAttempts: 1`). Pinned by
// `__tests__/version-fix.test.ts`.

/** Fix rounds a version gets; after them its verify item stays `failed` and `version_verify_failed` is shown. */
export const VERSION_FIX_ROUNDS = 3;
/** The most characters of a fix item's body (the failing check's gap and evidence, redacted). */
export const FIX_BODY_MAX = 1_500;
const TITLE_MAX = 120;
/** A fix item's own words, before the quoted check output. */
const FIX_LEAD = "Make this failing check of the version's verify pass.\n\n## Evidence\n";

/** One check the verify goal's newest judged attempt failed: its id, what is missing and its evidence. */
export interface FailingCheck {
  id: string;
  gap: string;
  excerpt: string;
}

/**
 * The checks the verify goal `goalId` failed, read only, every text redacted with the mission's patterns: the
 * newest judged attempt's failing criteria (`pass: false` or `status: 'fail'`). With no per-check verdict, the
 * evidence pack's newest rejected gaps (`gap-<n>`), else one `verification` check carrying the pack's text.
 */
export function failingChecks(
  reads: DiagnoseDeps['reads'],
  goalId: string,
  redactPatterns?: string[],
): FailingCheck[] {
  const clean = (s: string) => redactString(s, redactPatterns);
  const verdict = [...(reads.attempts?.(goalId) ?? [])]
    .reverse()
    .find((a) => a.verdict !== null)?.verdict;
  const failed = (verdict?.perCriterion ?? []).filter(
    (c) => c.pass === false || c.status === 'fail',
  );
  if (failed.length > 0) {
    return failed.map((c) => ({
      id: clean(c.id),
      gap: clean(c.gap ?? 'the check failed'),
      excerpt: clean(c.evidence ?? ''),
    }));
  }
  const pack = buildEvidencePack(reads, goalId, redactPatterns);
  const rejected = [...pack.signals]
    .reverse()
    .find((s) => s.kind === 'rejected' && (s.gaps?.length ?? 0) > 0);
  if (rejected?.gaps !== undefined) {
    return rejected.gaps.map((gap, i) => ({ id: `gap-${i + 1}`, gap, excerpt: '' }));
  }
  const newest = pack.signals.at(-1);
  return [
    {
      id: 'verification',
      gap: pack.errorText ?? newest?.text ?? 'the verify goal failed with nothing recorded',
      excerpt: pack.text,
    },
  ];
}

/** The verify goals of `versionId` that already produced fix items: one per fix round (`role: 'version_fix'`). */
export function fixRoundsOf(events: readonly MissionEvent[], versionId: string): Set<string> {
  const rounds = new Set<string>();
  for (const e of events) {
    if (e.kind !== 'backlog_item') continue;
    const p = payloadOf(e);
    if (p.role === 'version_fix' && p.version_id === versionId && typeof p.from === 'string') {
      rounds.add(p.from);
    }
  }
  return rounds;
}

/** The deterministic id of the fix item for check `checkId` of verify goal `goalId`: a second host derives the same row. */
export const versionFixItemId = (versionId: string, goalId: string, checkId: string): string =>
  `vfix-${versionId}-${sha256(`${goalId}\n${checkId}`).slice(0, 12)}`;

/** The `fyi` refId that records a version's verify failure past its fix rounds, once per verify goal. */
export const verifyFailedRef = (itemId: string, goalId: string): string =>
  `version-verify-failed:${itemId}:${goalId}`;

export interface VersionFixDeps {
  store: Pick<
    MissionStoreNoUpdate,
    'listBacklog' | 'insertBacklogItem' | 'listEvents' | 'hasEvent'
  >;
  audit: Pick<MissionAudit, 'append'>;
  machine: Pick<MissionStateMachine, 'retryByMission'>;
  diagnose: DiagnoseDeps;
}

export type VersionFixOutcome =
  /** Fix items for each failing check (new or already written) and the verify item back to `adopted`. */
  | { kind: 'fixing'; round: number; items: string[] }
  /** `VERSION_FIX_ROUNDS` rounds were spent: the verify item stays `failed`; `version_verify_failed` names `checks`. */
  | { kind: 'capped'; checks: string[] };

/**
 * The mission's answer to a failed verify item (`isVersionVerifyItem`) whose diagnosis is not an Ethos bug or
 * the environment (those stay D1's park or block, `retryFailedItems`). For each failing check of its goal
 * (`failingChecks`) a `proposed` plan item "Fix: <check id>" is inserted, body the gap and evidence (redacted,
 * at most `FIX_BODY_MAX`), ranked between the version's last other item and the verify item, with a
 * `backlog_item` event `{ role: 'version_fix', from: <verify goal>, version_id, check_id }`; the plan adoption
 * adopts it like any plan item. Then the verify item is retried as `mission:<id>` (never `mission:auto`, so the
 * D1 auto-retry budget is not spent). Rounds are the distinct `from` goals (`fixRoundsOf`): a failure past
 * `VERSION_FIX_ROUNDS` writes no fix item, leaves the item `failed` and records an `fyi`
 * `version_verify_failed` naming the checks, once per goal (`BlockedTracker` shows it). Idempotent per goal.
 */
export function fixVerifyFailure(
  deps: VersionFixDeps,
  mission: Pick<Mission, 'id'>,
  verify: BacklogItem,
): VersionFixOutcome {
  const { store, audit, machine } = deps;
  const goalId = verify.goalId ?? 'none';
  const versionId = verify.versionId ?? '';
  const rounds = fixRoundsOf(store.listEvents(mission.id), versionId);
  const checks = failingChecks(deps.diagnose.reads, goalId, deps.diagnose.redactPatterns);
  if (!rounds.has(goalId) && rounds.size >= VERSION_FIX_ROUNDS) {
    const ref = verifyFailedRef(verify.id, goalId);
    if (!store.hasEvent(mission.id, 'fyi', ref)) {
      const ids = checks.map((c) => oneLine(c.id, TITLE_MAX));
      audit.append({
        missionId: mission.id,
        kind: 'fyi',
        actor: 'system',
        refStore: 'missions',
        refId: ref,
        payload: {
          code: 'version_verify_failed',
          title: oneLine(
            `${verify.title} still fails after ${VERSION_FIX_ROUNDS} fix rounds: ${ids.join(', ')}`,
            300,
          ),
          item_id: verify.id,
          goal_id: goalId,
          version_id: versionId,
          checks: ids,
        },
      });
    }
    return { kind: 'capped', checks: checks.map((c) => c.id) };
  }
  const backlog = store.listBacklog(mission.id);
  const below = backlog
    .filter(
      (i) =>
        i.sourceKind === 'plan' &&
        i.versionId === verify.versionId &&
        i.id !== verify.id &&
        i.rank < verify.rank,
    )
    .reduce((max, i) => Math.max(max, i.rank), verify.rank - 1);
  const step = (verify.rank - below) / (checks.length + 1);
  const items = checks.map((c, j) => {
    const id = versionFixItemId(versionId, goalId, c.id);
    if (!backlog.some((i) => i.id === id)) {
      store.insertBacklogItem({
        id,
        missionId: mission.id,
        versionId,
        sourceKind: 'plan',
        sourceRef: versionId,
        title: oneLine(`Fix: ${c.id}`, TITLE_MAX),
        // The check's gap and evidence are the verify run's output, data and not intent: under `## Evidence`, so
        // the plan adoption's grant check never reads a target out of them (`grantTextOf`).
        bodyMd: `${FIX_LEAD}${oneLine(`${c.gap} Evidence: ${c.excerpt}`, FIX_BODY_MAX - FIX_LEAD.length)}`,
        kind: 'code',
        rank: below + step * (j + 1),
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
          sourceRef: versionId,
          role: 'version_fix',
          from: goalId,
          version_id: versionId,
          check_id: oneLine(c.id, TITLE_MAX),
        },
      });
    }
    return id;
  });
  const round = rounds.has(goalId) ? rounds.size : rounds.size + 1;
  if (verify.state === 'failed') {
    machine.retryByMission(
      mission.id,
      verify.id,
      missionActor(mission.id),
      `fix round ${round} of ${VERSION_FIX_ROUNDS}: verify again once the fix items are done`,
    );
  }
  return { kind: 'fixing', round, items };
}
