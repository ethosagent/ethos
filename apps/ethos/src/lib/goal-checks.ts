import {
  EthosError,
  type ExecutableCheck,
  type Goal,
  type GoalCheckDraft,
  type GoalCheckLock,
  type GoalStore,
  type GoalVerificationStore,
  type Matcher,
} from '@ethosagent/types';
import {
  checkStrength,
  classifyTier,
  type ReviewErrorCode,
  ReviewServiceError,
} from '@ethosagent/wiring';

// What `ethos goals` and `/goal checks|approve` share: reading a goal's drafted checks, binding an
// approval to the sha the person typed, and the exit code of each refusal. The decision itself is
// `GoalReviewService` (extensions/goal-verifier), injected; nothing here locks or runs anything.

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
    case 'resume_failed':
      return 2;
    case 'forbidden':
      return 3;
    case 'weak_spec':
      return 4;
    case 'not_found':
      return 1;
  }
}

export function describeMatcher(m: Matcher): string {
  switch (m.op) {
    case 'equals':
      return `equals ${JSON.stringify(m.value)}${m.trim ? ' (trimmed)' : ''}`;
    case 'contains':
      return `contains ${JSON.stringify(m.value)}`;
    case 'not_contains':
      return `does not contain ${JSON.stringify(m.value)}`;
    case 'regex':
      return `matches /${m.pattern}/${m.flags ?? ''}`;
    case 'json_equals':
      return `${m.path} == ${JSON.stringify(m.value)}`;
    case 'number':
      return `number${m.path ? ` at ${m.path}` : ''} ${m.cmp} ${m.value}`;
  }
}

function detailLines(c: ExecutableCheck): string[] {
  switch (c.kind) {
    case 'test':
      return [c.run, `locks: ${c.lockFiles.join(', ') || 'none'}   report: ${c.report}`];
    case 'command':
      return [
        c.run,
        [
          `exit ${c.expectExit ?? 0}`,
          ...(c.stdout ? [`stdout ${describeMatcher(c.stdout)}`] : []),
          ...(c.stderr ? [`stderr ${describeMatcher(c.stderr)}`] : []),
          ...(c.network === 'egress' ? ['network: egress'] : []),
        ].join('   '),
      ];
    case 'http':
      return [
        `${c.method} ${c.url}`,
        `expect status ${[c.expectStatus].flat().join(' or ')}${c.body_match ? `   body ${describeMatcher(c.body_match)}` : ''}`,
      ];
    case 'sql':
      return [`${c.driver}  ${c.query}`, `expect: ${describeMatcher(c.expect)}   dsn: ${c.dsn}`];
    case 'file':
      return [`${c.path} ${c.exists ? 'exists' : 'does not exist'}`];
  }
}

const GUTTER = ' '.repeat(29);

/**
 * Warnings shown before approval. The same codes the web card shows (`GoalReviewWebService.get`,
 * apps/web-api): `weak_spec`, `docker_unavailable`.
 */
export async function checkWarnings(
  draft: GoalCheckDraft,
  dockerAvailable: () => Promise<boolean>,
): Promise<string[]> {
  const out: string[] = [];
  if (!draft.spec.checks.some((c) => checkStrength(c) === 'strong')) {
    out.push(
      'This spec has no strong check; approving it needs --ack-weak (a weak check mostly proves a command exited).',
    );
  }
  if (draft.spec.checks.some((c) => c.kind !== 'http') && !(await dockerAvailable())) {
    out.push(
      'Docker is not available: sandboxed checks cannot be verified, so this goal will end in needs review.',
    );
  }
  return out;
}

export function formatChecks(
  goal: Goal,
  draft: GoalCheckDraft,
  warnings: readonly string[],
): string[] {
  const tier = classifyTier(draft.spec);
  const sha = draft.draftSha256;
  const lines = [
    `Goal ${goal.id}  "${goal.title}"   status: ${goal.status}   tier: ${tier}   draft rev ${draft.rev}  sha ${sha.slice(0, 4)}…${sha.slice(-2)}`,
    ...warnings.map((w) => `  ! ${w}`),
  ];
  draft.spec.checks.forEach((c, i) => {
    const [first = '', ...rest] = detailLines(c);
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

const SHA_PREFIX = /^[0-9a-f]{4,64}$/;

/**
 * Approve the draft whose hash starts with `shaPrefix` (and whose rev is `rev`, when given). A prefix
 * that does not match the latest draft is `conflict`: the approver saw something that has since changed.
 * The review service then compares the FULL hash again (`GoalReviewService.approveDraft`).
 */
export async function approveShownDraft(
  d: { store: GoalChecksReader; review: GoalReviewCliPort },
  i: { goalId: string; shaPrefix: string; rev?: number; acknowledgeWeak: boolean },
): Promise<GoalCheckLock> {
  if (!SHA_PREFIX.test(i.shaPrefix)) {
    throw new EthosError({
      code: 'INVALID_INPUT',
      cause: `"${i.shaPrefix}" is not a draft hash prefix`,
      action: 'Pass at least 4 hex characters of the sha shown by `ethos goals checks <id>`.',
    });
  }
  const { draft } = readDraft(d.store, i.goalId);
  if ((i.rev !== undefined && i.rev !== draft.rev) || !draft.draftSha256.startsWith(i.shaPrefix)) {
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
  return `Locked ${h.slice(0, 4)}…${h.slice(-2)} (${lock.tier}, ${lock.approvedVia}). Goal running.`;
}
