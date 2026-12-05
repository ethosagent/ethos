import {
  EthosError,
  type Goal,
  type GoalCheckDraft,
  type GoalCheckLock,
  type GoalStore,
  type GoalVerificationStore,
} from '@ethosagent/types';
import {
  approvalWarnings,
  checkStrength,
  classifyTier,
  describeCheck,
  type ReviewErrorCode,
  ReviewServiceError,
} from '@ethosagent/wiring';

// What `ethos goals` and `/goal checks|approve` share: reading a goal's drafted checks, binding an
// approval to the sha the person typed, and the exit code of each refusal. The decision itself is
// `GoalReviewService` (extensions/goal-verifier), injected; nothing here locks or runs anything.
//
// Limitation (no enforcer): `approveShownDraft` always sends `operator: true`. That is right only
// because `ethos goals` and `/goal approve` (runGoalSlash, called from chat.ts and tui-capabilities.ts)
// are operator-local surfaces. `LoopGoals.review` must never be wired into a channel path (Task D4).

/** The two review-service calls the CLI makes; `GoalReviewService` satisfies it structurally. */
export interface GoalReviewCliPort {
  approveDraft(i: {
    goalId: string;
    rev: number;
    draftSha256: string;
    actor: string;
    via: 'cli';
    operator: boolean;
    acknowledgeWeak: boolean;
  }): Promise<GoalCheckLock>;
  rejectDraft(i: {
    goalId: string;
    reason: string;
    runUnverified: boolean;
    actor: string;
    via: 'cli';
  }): Promise<Goal>;
  /** A person's accept, reject or retry of a `needs_review` goal. */
  decideReview(i: {
    goalId: string;
    kind: 'accept' | 'reject' | 'retry';
    note: string;
    actor: string;
    via: 'cli';
  }): Promise<Goal>;
  /** Records the first look at a review, once. */
  markReviewStarted(goalId: string, actor: string): void;
  /** A completed goal was not done (`GoalReviewService.reopen`); once per goal. The web evidence page and `ethos goals reopen` call it. */
  reopen(i: { goalId: string; reason: string; actor: string; via: 'cli' }): Goal | Promise<Goal>;
}

export type GoalChecksReader = Pick<GoalStore, 'get'> &
  Pick<GoalVerificationStore, 'latestDraft' | 'getLock'>;

/**
 * The one place a `ReviewErrorCode` becomes a CLI exit code: 2 the draft or goal moved (stale), 3
 * forbidden, 4 a weak spec without `--ack-weak`, 1 anything else (not found).
 */
export function goalChecksExitCode(code: ReviewErrorCode): number {
  switch (code) {
    case 'conflict':
    case 'bad_state':
    case 'lock_mismatch':
      return 2;
    case 'forbidden':
      return 3;
    case 'weak_spec':
      return 4;
    case 'not_found':
    case 'unavailable':
      return 1;
    default:
      // A code added to goal-verifier without a case here must not become exit 0. Pinned by
      // __tests__/goals-command.test.ts "an unknown review code is an error, never exit 0".
      throw new EthosError({
        code: 'INTERNAL',
        cause: `unmapped review refusal "${String(code)}"`,
        action: 'Add it to goalChecksExitCode (apps/ethos/src/lib/goal-checks.ts).',
      });
  }
}

const GUTTER = ' '.repeat(29);

/** A warning code (`approvalWarnings`, extensions/goal-verifier) as the sentence the person reads. */
export function warningProse(code: string): string {
  if (code === 'weak_spec') {
    return 'This spec has no strong check; approving it needs --ack-weak (a weak check mostly proves a command exited).';
  }
  if (code === 'docker_unavailable') {
    return 'Docker is not available: sandboxed checks cannot be verified, so this goal will end in needs review.';
  }
  if (code.startsWith('already_passing:')) {
    return `Check ${code.slice('already_passing:'.length)} already passes before any work is done, so it cannot show the goal was achieved.`;
  }
  if (code.startsWith('workspace_modified:')) {
    return `The workspace was already modified by ${code.slice('workspace_modified:'.length)} attempt(s) before these checks were drafted: locked files and the baseline capture that work, so a check may already pass.`;
  }
  return code;
}

/** Warning codes for a draft: `approvalWarnings` with this surface's docker probe. */
export async function checkWarnings(
  draft: GoalCheckDraft,
  d: {
    dockerAvailable: () => Promise<boolean>;
    alreadyPassing?: (goalId: string) => readonly string[];
    store?: Pick<GoalStore, 'getAttempts'>;
  },
): Promise<string[]> {
  return approvalWarnings({
    draft,
    dockerAvailable: await d.dockerAvailable(),
    alreadyPassing: d.alreadyPassing?.(draft.goalId) ?? [],
    attemptsRun: d.store?.getAttempts(draft.goalId).length ?? 0,
  });
}

export function formatChecks(
  goal: Goal,
  draft: GoalCheckDraft,
  warningCodes: readonly string[],
): string[] {
  const tier = classifyTier(draft.spec);
  const sha = draft.draftSha256;
  const lines = [
    `Goal ${goal.id}  "${goal.title}"   status: ${goal.status}   tier: ${tier}   draft rev ${draft.rev}  sha ${sha.slice(0, 4)}…${sha.slice(-2)}`,
    ...warningCodes.map((w) => `  ! ${warningProse(w)}`),
  ];
  draft.spec.checks.forEach((c, i) => {
    const [first = '', ...rest] = describeCheck(c);
    lines.push(`  ${i + 1} ${c.id.padEnd(16)} ${c.kind.padEnd(7)} ${first}`);
    for (const l of rest) lines.push(`${GUTTER}${l}`);
    lines.push(
      `${GUTTER}${checkStrength(c)}${c.baseline && c.baseline !== 'any' ? `   ${c.baseline}` : ''}`,
    );
  });
  for (const r of draft.spec.rubric) {
    lines.push(
      `  R ${r.id.padEnd(16)} rubric  "${r.description}"  weight ${r.weight}  evidence: ${r.evidence.join(', ') || 'none'}`,
    );
  }
  lines.push(`  pass threshold ${draft.spec.threshold}`);
  return lines;
}

/** The goal and its latest draft, or a not-found refusal the caller maps to an exit code. */
export function readDraft(
  store: GoalChecksReader,
  goalId: string,
): { goal: Goal; draft: GoalCheckDraft } {
  const goal = store.get(goalId);
  if (!goal) throw new ReviewServiceError('not_found', `goal ${goalId} not found`);
  const draft = store.latestDraft(goalId);
  if (!draft) throw new ReviewServiceError('not_found', `goal ${goalId} has no drafted checks`);
  return { goal, draft };
}

const SHA_PREFIX = /^[0-9a-f]{8,64}$/;

/**
 * Approve the latest draft, but only if the person names it: `rev` must be the latest rev and
 * `shaPrefix` (at least 8 hex characters, any case) must be a prefix of that draft's FULL hash.
 * Either mismatch is `conflict`: the approver saw something that has since changed. Enforced here
 * and pinned by __tests__/goals-command.test.ts "binds to the shown rev and hash". Past this point the
 * service receives the store's own rev and full hash, so `GoalReviewService.approveDraft`'s comparison
 * is against the store, not against what the person typed; this function is the only binding on CLI
 * and slash. (The web card sends the full hash it displayed, which the service does compare.)
 */
export async function approveShownDraft(
  d: { store: GoalChecksReader; review: GoalReviewCliPort },
  i: { goalId: string; shaPrefix: string; rev: number; acknowledgeWeak: boolean },
): Promise<GoalCheckLock> {
  const prefix = i.shaPrefix.toLowerCase();
  if (!SHA_PREFIX.test(prefix)) {
    throw new EthosError({
      code: 'INVALID_INPUT',
      cause: `"${i.shaPrefix}" is not a draft hash prefix`,
      action: 'Pass at least 8 hex characters of the sha shown by `ethos goals checks <id>`.',
    });
  }
  const { draft } = readDraft(d.store, i.goalId);
  if (i.rev !== draft.rev || !draft.draftSha256.startsWith(prefix)) {
    throw new ReviewServiceError(
      'conflict',
      `the checks changed: latest is rev ${draft.rev} sha ${draft.draftSha256.slice(0, 8)}; review them again with \`ethos goals checks ${i.goalId}\``,
    );
  }
  return d.review.approveDraft({
    goalId: i.goalId,
    rev: draft.rev,
    draftSha256: draft.draftSha256,
    actor: 'cli',
    via: 'cli',
    operator: true,
    acknowledgeWeak: i.acknowledgeWeak,
  });
}

export function lockedLine(lock: GoalCheckLock): string {
  const h = lock.payloadSha256;
  return `Locked ${h.slice(0, 4)}…${h.slice(-2)} (${lock.tier}, ${lock.approvedVia}). Approved: the goal starts when a running Ethos host (ethos serve or the gateway) picks it up.`;
}
