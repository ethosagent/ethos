import { EthosError } from '@ethosagent/types';
import { ReviewServiceError, readReview } from '@ethosagent/wiring';
import { splitJson } from '../json-output';
import {
  approveShownDraft,
  checkWarnings,
  formatChecks,
  type GoalChecksReader,
  type GoalReviewCliPort,
  goalChecksExitCode,
  lockedLine,
  readDraft,
} from '../lib/goal-checks';
import {
  formatReview,
  type GoalReviewReader,
  isReviewDecision,
  REVIEW_DECISIONS,
  reviewOutcome,
} from '../lib/goal-review-cli';

// ethos goals checks <id>
// ethos goals approve <id> --rev <n> --sha <prefix, >= 8 hex> [--ack-weak]
// ethos goals reject <id> [--unverified] [--reason <text>]
// ethos goals review <id> [accept|reject|retry] [--note <text>]   (all take --json)
//
// Exit codes: 0 ok, 1 usage or not found, 2 conflict (the checks moved: stale), 3 forbidden (tier),
// 4 weak spec without --ack-weak. The mapping is `goalChecksExitCode` (lib/goal-checks.ts); pinned by
// __tests__/goals-command.test.ts "approve exit codes". The decision is `GoalReviewService`, injected.

const USAGE =
  'Usage: ethos goals (checks <id> | approve <id> --rev <n> --sha <prefix> [--ack-weak] | reject <id> [--unverified] [--reason <text>] | review <id> [accept|reject|retry] [--note <text>])';

const usageError = (cause: string): EthosError =>
  new EthosError({ code: 'INVALID_INPUT', cause, action: USAGE });

export interface GoalsCommandDeps {
  store: GoalChecksReader & GoalReviewReader;
  review: GoalReviewCliPort;
  /** Docker reachable now (`DockerBackend.isAvailable`). */
  dockerAvailable: () => Promise<boolean>;
  /** Ids of checks that already pass on the untouched workspace; D4 supplies it. */
  alreadyPassing?: (goalId: string) => readonly string[];
  /**
   * Whether a long-lived Ethos host (`ethos gateway start` / `ethos boot`, which hold `gateway.lock`) is up to
   * pick an approved goal up (P28: this command records the decision and starts nothing). Absent: say nothing.
   */
  hostRunning?: () => boolean;
  out: (line: string) => void;
  err: (line: string) => void;
}

/** Where an approved goal runs: the CLI never runs it (P28), a running host's sweep does. */
function hostNote(d: GoalsCommandDeps): string {
  if (!d.hostRunning) return '';
  return d.hostRunning()
    ? 'It will run on the running Ethos host.'
    : 'No Ethos host is running: start `ethos serve` (or `ethos gateway start`) and the goal will start.';
}

function flagValue(args: readonly string[], flag: string): string | undefined {
  const at = args.indexOf(flag);
  if (at === -1) return undefined;
  const v = args[at + 1];
  if (v === undefined || v.startsWith('--')) throw usageError(`${flag} needs a value`);
  return v;
}

/**
 * `review <id>` shows the review (and records the first look); `review <id> accept|reject|retry [--note]` decides it.
 * A refusal is an exit code through the caller's `catch`, like every other subcommand.
 */
async function runReview(
  goalId: string,
  rest: readonly string[],
  json: boolean,
  d: GoalsCommandDeps,
): Promise<number> {
  const word = rest[0]?.startsWith('--') ? undefined : rest[0];
  if (word !== undefined && !isReviewDecision(word)) {
    throw usageError(`unknown decision "${word}"; use ${REVIEW_DECISIONS.join('|')}`);
  }
  const note = flagValue(rest, '--note') ?? '';
  if (word === undefined) {
    const view = readReview(d.store, goalId);
    const goal = d.store.get(goalId);
    d.review.markReviewStarted(goalId, 'cli');
    if (json) d.out(JSON.stringify({ ok: true, review: view }));
    else if (goal) {
      const hint = `ethos goals review ${goalId} accept|reject|retry [--note <text>]`;
      for (const l of formatReview(goal, view, hint)) d.out(l);
    }
    return 0;
  }
  const goal = await d.review.decideReview({ goalId, kind: word, note, actor: 'cli', via: 'cli' });
  d.out(
    json
      ? JSON.stringify({ ok: true, goal: { id: goal.id, status: goal.status } })
      : [reviewOutcome(goal, word), word === 'retry' ? hostNote(d) : ''].filter(Boolean).join('\n'),
  );
  return 0;
}

/** Run one subcommand and return its exit code. Bad input throws `EthosError`; a review refusal is an exit code. */
export async function runGoalsCommand(
  argv: readonly string[],
  d: GoalsCommandDeps,
): Promise<number> {
  const { json, args } = splitJson(argv);
  const [sub, goalId] = args;
  if (!sub) throw usageError('missing subcommand');
  if (sub !== 'checks' && sub !== 'approve' && sub !== 'reject' && sub !== 'review') {
    throw usageError(`unknown subcommand "${sub}"`);
  }
  if (!goalId || goalId.startsWith('--')) throw usageError('missing goal id');
  const rest = args.slice(2);
  try {
    if (sub === 'review') return await runReview(goalId, rest, json, d);
    if (sub === 'checks') {
      const { goal, draft } = readDraft(d.store, goalId);
      const warnings = await checkWarnings(draft, d);
      if (json) {
        d.out(
          JSON.stringify({ ok: true, goal: { id: goal.id, status: goal.status }, draft, warnings }),
        );
        return 0;
      }
      for (const l of formatChecks(goal, draft, warnings)) d.out(l);
      d.out(
        `Approve with: ethos goals approve ${goalId} --rev ${draft.rev} --sha ${draft.draftSha256.slice(0, 8)}`,
      );
      return 0;
    }
    if (sub === 'approve') {
      const shaPrefix = flagValue(rest, '--sha');
      if (!shaPrefix)
        throw usageError('approve needs --sha <prefix> (the sha `ethos goals checks` shows)');
      const revText = flagValue(rest, '--rev');
      if (revText === undefined) {
        throw usageError('approve needs --rev <n> (the draft rev `ethos goals checks` shows)');
      }
      const rev = Number(revText);
      if (!Number.isInteger(rev) || rev < 1) throw usageError('--rev must be a positive integer');
      const lock = await approveShownDraft(d, {
        goalId,
        shaPrefix,
        rev,
        acknowledgeWeak: rest.includes('--ack-weak'),
      });
      d.out(json ? JSON.stringify({ ok: true, lock }) : [lockedLine(lock), hostNote(d)].join('\n'));
      return 0;
    }
    const goal = await d.review.rejectDraft({
      goalId,
      reason: flagValue(rest, '--reason') ?? '',
      runUnverified: rest.includes('--unverified'),
      actor: 'cli',
      via: 'cli',
    });
    const unverified = rest.includes('--unverified');
    d.out(
      json
        ? JSON.stringify({ ok: true, goal: { id: goal.id, status: goal.status } })
        : `Checks rejected. Goal ${goal.id} is ${goal.status}.${unverified ? `\n${hostNote(d)}` : ''}`,
    );
    return 0;
  } catch (err) {
    if (err instanceof ReviewServiceError) {
      if (err.code === 'not_found') {
        throw new EthosError({
          code: 'NOT_FOUND',
          cause: err.message,
          action: 'List goals with /goals in `ethos chat`, or check the id.',
        });
      }
      d.err(err.message);
      return goalChecksExitCode(err.code);
    }
    throw err;
  }
}

/**
 * Entry from `ethos goals ...`. The review service is composed by wiring (Task D4:
 * `createGoalVerification` → `GoalReviewService`) and handed to `runGoalsCommand`; until a host
 * provides one, the command says so instead of building a second service of its own.
 */
export async function runGoals(
  argv: string[],
  load: () => Promise<GoalsCommandDeps | null>,
): Promise<void> {
  const deps = await load();
  if (!deps) {
    throw new EthosError({
      code: 'NOT_CONFIGURED',
      cause: 'Goal check approval is not available: verifier-first goals are not enabled.',
      action: 'Set goals.verifier.mode to optional or required in config.yaml, then retry.',
    });
  }
  const code = await runGoalsCommand(argv, deps);
  if (code !== 0) process.exitCode = code;
}
