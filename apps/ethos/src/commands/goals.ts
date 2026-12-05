import { type CreateGoalInput, EthosError, type Goal } from '@ethosagent/types';
import {
  checkCreatorSpec,
  ReviewServiceError,
  readReview,
  type VerifierMetrics,
} from '@ethosagent/wiring';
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
import { type DraftChecksOutcome, runChecksDraft } from '../lib/goal-draft-cli';
import {
  type EvidenceBytesReader,
  type EvidencePruneDeps,
  evidenceView,
  findEvidenceRow,
  formatEvidence,
  readEvidenceText,
} from '../lib/goal-evidence-cli';
import { formatMetrics } from '../lib/goal-metrics-cli';
import {
  formatReview,
  type GoalReviewReader,
  isReviewDecision,
  oneLine,
  REVIEW_DECISIONS,
  reviewOutcome,
} from '../lib/goal-review-cli';
import { GOAL_EXECUTION_UNAVAILABLE } from '../lib/goal-slash';

// ethos goals create "<goal text>" [--checks <file.json>] [--quick] [--max-attempts <n>] [--max-cost <usd>]
// ethos goals checks <id>
// ethos goals checks draft <id>        (foreground planning turn for an interrupted / needs_clarification goal; see lib/goal-draft-cli.ts)
// ethos goals approve <id> --rev <n> --sha <prefix, >= 8 hex> [--ack-weak]
// ethos goals reject <id> [--unverified] [--reason <text>]
// ethos goals review <id> [accept|reject|retry] [--note <text>]
// ethos goals reopen <id> --reason <text>
// ethos goals evidence <id> [<evidence id | sha256 prefix>]
// ethos goals evidence prune [--older-than <days>] [--dry-run]
// ethos goals metrics [--since <days, default 30>]               (all take --json)
//
// `create` runs the goal in the FOREGROUND (create -> startGoal -> whenIdle): this process is released right
// after, and no other host picks up a `running` goal another process created. It stops at a terminal status or
// at one that waits on a person (awaiting_approval, needs_review, needs_clarification). Ctrl-C leaves the row
// `running`; the next host's recoverOrphans marks it `interrupted`, and it resumes from the web or `/goal resume`.
// `--checks` is a creator spec: it goes through `checkCreatorSpec` (the same `validateCheckSpec` a drafted spec
// passes) before any row is written; pinned by __tests__/goals-create-command.test.ts.
//
// Exit codes: 0 ok, 1 usage or not found (or `create` ended with the goal `failed`, or `checks draft` planning ended elsewhere than awaiting_approval), 2 conflict (the checks moved: stale; `checks draft` refused by status, lock or attempts), 3 forbidden (tier),
// 4 weak spec without --ack-weak. The mapping is `goalChecksExitCode` (lib/goal-checks.ts); pinned by
// __tests__/goals-command.test.ts "approve exit codes". The decision is `GoalReviewService`, injected.

const USAGE =
  'Usage: ethos goals (create "<goal text>" [--checks <file.json>] [--quick] [--max-attempts <n>] [--max-cost <usd>] | checks <id> | checks draft <id> | approve <id> --rev <n> --sha <prefix> [--ack-weak] | reject <id> [--unverified] [--reason <text>] | review <id> [accept|reject|retry] [--note <text>] | reopen <id> --reason <text> | evidence <id> [<evidence id or sha256 prefix>] | evidence prune [--older-than <days>] [--dry-run] | metrics [--since <days>])';

const usageError = (cause: string): EthosError =>
  new EthosError({ code: 'INVALID_INPUT', cause, action: USAGE });

export interface GoalsCommandDeps {
  store: GoalChecksReader & GoalReviewReader;
  review: GoalReviewCliPort;
  /** Docker reachable now (`DockerBackend.isAvailable`). */
  dockerAvailable: () => Promise<boolean>;
  /** Evidence bytes (`EvidenceStore.read`); absent: `evidence <id> <sha>` says it is not available. */
  evidence?: EvidenceBytesReader;
  /** `evidence prune`; absent: it is NOT_CONFIGURED (a host with no evidence store has nothing to prune). */
  evidencePrune?: EvidencePruneDeps;
  /** Verification metrics for a window in epoch ms (`LoopGoals.metrics`); absent: `metrics` is NOT_CONFIGURED. */
  metrics?: (window: { since: number; until: number }) => Promise<VerifierMetrics>;
  /** Ids of checks that already pass on the untouched workspace; D4 supplies it. */
  alreadyPassing?: (goalId: string) => readonly string[];
  /**
   * Whether a long-lived Ethos host (`ethos gateway start` / `ethos boot`, which hold `gateway.lock`) is up to
   * pick an approved goal up (P28: this command records the decision and starts nothing). Absent: say nothing.
   */
  hostRunning?: () => boolean;
  /** What `create` needs to run a goal in this process; absent: `create` is NOT_CONFIGURED. */
  run?: GoalsRunFace;
  out: (line: string) => void;
  err: (line: string) => void;
}

/** The largest `--checks` file `create` reads (the spec itself is bounded again by `validateCheckSpec`). */
export const MAX_CHECKS_FILE_BYTES = 256 * 1024;

export interface GoalsRunFace {
  personalityId: string;
  configuredDrivers: ReadonlySet<string>;
  /** Wiring `GoalVerification.verifies`; `() => false` when no verifier is composed. */
  verifies(personalityId: string): boolean;
  /** Wiring `GoalVerification.creatorSkipReason`: the skip rule this create would hit; a `--checks` spec on it is refused. */
  creatorSkipReason?(g: {
    origin: string;
    maxAttempts?: number;
    maxCostUsd?: number | null;
  }): 'small' | 'origin' | null;
  canExecute(): boolean;
  create(input: CreateGoalInput): Goal;
  startGoal(goalId: string): Promise<void>;
  whenIdle(): Promise<void>;
  /** `GoalRunner.draftChecks`; absent: `checks draft` is NOT_CONFIGURED. */
  draftChecks?(goalId: string): Promise<DraftChecksOutcome>;
  /** Reads a user-supplied path; throws `EthosError` past `maxBytes` or when unreadable. */
  readFile(path: string, maxBytes: number): Promise<string>;
}

/** Where an approved goal runs: the CLI never runs it (P28), a running host's sweep does. */
function hostNote(d: GoalsCommandDeps): string {
  if (!d.hostRunning) return '';
  return d.hostRunning()
    ? 'It will run on the running Ethos host.'
    : 'No gateway host lock found. If `ethos serve` is not running either, start one and the goal will start.';
}

function flagValue(args: readonly string[], flag: string): string | undefined {
  const at = args.indexOf(flag);
  if (at === -1) return undefined;
  if (args.indexOf(flag, at + 1) !== -1) throw usageError(`${flag} was given more than once`);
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
  // The decision word comes right after the id; one found anywhere else (`review g_1 --note n accept`) is an
  // error, never a silent view. Pinned by goals-review-command.test.ts "a decision after the flags".
  const stray = rest.filter((t, i) => !t.startsWith('--') && rest[i - 1] !== '--note');
  if (stray.length > (word === undefined ? 0 : 1)) {
    throw usageError(
      `put the decision right after the goal id: review ${goalId} <decision> [--note <text>]`,
    );
  }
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
      ? goalJson(goal)
      : [reviewOutcome(goal, word), word === 'retry' ? hostNote(d) : ''].filter(Boolean).join('\n'),
  );
  return 0;
}

/** The `--json` body of a decision that returns the goal. */
const goalJson = (g: { id: string; status: string }): string =>
  JSON.stringify({ ok: true, goal: { id: g.id, status: g.status } });

/** `reopen <id> --reason <text>`: a completed goal was not done (once per goal; a refusal is exit 2). */
async function runReopen(
  goalId: string,
  rest: readonly string[],
  json: boolean,
  d: GoalsCommandDeps,
): Promise<number> {
  const reason = flagValue(rest, '--reason');
  if (!reason?.trim()) throw usageError('reopen needs --reason <text>');
  // `rest` is the reason flag and its one value; anything else (an unquoted multi-word reason) is refused,
  // not silently cut. Pinned by goals-review-command.test.ts "a stray positional".
  if (rest.length !== 2) throw usageError('reopen takes only --reason "<text>" (quote the reason)');
  const goal = await d.review.reopen({ goalId, reason, actor: 'cli', via: 'cli' });
  d.out(
    json
      ? goalJson(goal)
      : `Reopen recorded for goal ${goal.id}: it stays ${goal.status} and counts as not done.`,
  );
  return 0;
}

/** `evidence <id>` lists what was checked; `evidence <id> <key>` prints one blob as text. */
async function runEvidence(
  goalId: string,
  rest: readonly string[],
  json: boolean,
  d: GoalsCommandDeps,
): Promise<number> {
  const goal = d.store.get(goalId);
  if (!goal) {
    throw new EthosError({
      code: 'NOT_FOUND',
      cause: `goal ${goalId} not found`,
      action: 'List goals with /goals in `ethos chat`, or check the id.',
    });
  }
  if (rest.length > 1 || rest[0]?.startsWith('--')) {
    throw usageError('evidence takes one optional <evidence id or sha256 prefix>');
  }
  const rows = d.store.listEvidence(goalId);
  if (rest[0] === undefined) {
    const view = evidenceView(d.store.getAttempts(goalId), rows);
    if (json)
      d.out(JSON.stringify({ ok: true, goal: { id: goal.id, status: goal.status }, ...view }));
    else for (const l of formatEvidence(goal, view)) d.out(l);
    return 0;
  }
  const row = findEvidenceRow(rows, goalId, rest[0]);
  const { text, cut } = await readEvidenceText(d.evidence, row);
  if (json) d.out(JSON.stringify({ ok: true, row, text, truncated: cut || row.truncated }));
  else {
    d.out(text);
    if (cut || row.truncated) d.out('[truncated]');
  }
  return 0;
}

/**
 * `evidence prune [--older-than <days>] [--dry-run]`: purge the evidence of finished goals past retention. Never
 * automatic: an operator runs it (like `ethos cas gc`). The default age is `goals.verifier.evidenceRetentionDays`.
 */
async function runEvidencePrune(
  rest: readonly string[],
  json: boolean,
  d: GoalsCommandDeps,
): Promise<number> {
  const unknown = rest.filter(
    (t, i) => t !== '--dry-run' && t !== '--older-than' && rest[i - 1] !== '--older-than',
  );
  if (unknown.length > 0) {
    throw usageError(
      `evidence prune takes only --older-than <days> and --dry-run, not "${unknown[0]}"`,
    );
  }
  const dryRun = rest.includes('--dry-run');
  const given = flagValue(rest, '--older-than');
  const days = given === undefined ? undefined : Number(given);
  if (days !== undefined && (!Number.isInteger(days) || days < 1 || days > 36_500)) {
    throw usageError('--older-than must be a whole number of days from 1 to 36500');
  }
  const prune = d.evidencePrune;
  if (!prune) {
    throw new EthosError({
      code: 'NOT_CONFIGURED',
      cause: 'Evidence pruning is not available: this host composed no evidence store.',
      action: 'Run `ethos goals evidence prune` from a host with goals enabled.',
    });
  }
  const olderThanDays = days ?? prune.retentionDays;
  const r = await prune.run({ olderThanMs: olderThanDays * 86_400_000, dryRun });
  if (json) {
    d.out(JSON.stringify({ ok: true, dryRun, olderThanDays, ...r }));
    return 0;
  }
  const rows = (n: number) => `${n} evidence row${n === 1 ? '' : 's'}`;
  const scope = `${r.goals} terminal goal${r.goals === 1 ? '' : 's'}, evidence older than ${olderThanDays} days`;
  if (dryRun) {
    d.out(`Dry run: nothing was changed. Across ${scope}, it would purge ${rows(r.purged)}.`);
    d.out(
      `  ${r.blobsRemoved} blobs would be deleted (${r.bytesFreed} bytes); ${r.keptShared} kept: still referenced by another live row (the purged rows stay unreadable; only the bytes are kept).`,
    );
  } else {
    d.out(`Pruned ${scope}: ${rows(r.purged)} purged.`);
    d.out(
      `  ${r.blobsRemoved} blobs deleted (${r.bytesFreed} bytes freed); ${r.keptShared} kept: still referenced by another live row (the purged rows stay unreadable; only the bytes are kept).`,
    );
    d.out('  Rows, hashes and verdicts stay; lock payloads and baselines are never pruned.');
  }
  return 0;
}

/** `metrics [--since <days>]`: the same aggregates as the web strip (`goals.metrics`). */
async function runMetrics(
  rest: readonly string[],
  json: boolean,
  d: GoalsCommandDeps,
): Promise<number> {
  const days = Number(flagValue(rest, '--since') ?? '30');
  if (!Number.isInteger(days) || days < 1 || days > 3650) {
    throw usageError('--since must be a whole number of days from 1 to 3650');
  }
  if (!d.metrics) {
    throw new EthosError({
      code: 'NOT_CONFIGURED',
      cause: 'Goal metrics are not available: this host composed no goal store.',
      action: 'Run `ethos goals metrics` from a host with goals enabled.',
    });
  }
  const until = Date.now();
  const metrics = await d.metrics({ since: until - days * 86_400_000, until });
  if (json) d.out(JSON.stringify({ ok: true, metrics }));
  else for (const l of formatMetrics(metrics)) d.out(l);
  return 0;
}

const CREATE_FLAGS = new Set(['--checks', '--quick', '--max-attempts', '--max-cost']);
const KIB = 1024;

/** The goal text and flags of `create`; anything else is a usage error, never ignored. */
function parseCreate(rest: readonly string[]): {
  text: string;
  checks: string | undefined;
  quick: boolean;
  maxAttempts: number | undefined;
  maxCostUsd: number | undefined;
} {
  const text: string[] = [];
  for (let i = 0; i < rest.length; i++) {
    const t = rest[i] as string;
    if (t.startsWith('--')) {
      if (!CREATE_FLAGS.has(t)) throw usageError(`unknown option "${t}" for create`);
      if (t !== '--quick') i++;
    } else text.push(t);
  }
  if (text.length === 0) throw usageError('create needs the goal text');
  if (text.length > 1) throw usageError('create takes one goal text (quote it)');
  const attempts = flagValue(rest, '--max-attempts');
  const maxAttempts = attempts === undefined ? undefined : Number(attempts);
  if (maxAttempts !== undefined && (!Number.isInteger(maxAttempts) || maxAttempts < 1)) {
    throw usageError('--max-attempts must be a whole number, 1 or more');
  }
  const cost = flagValue(rest, '--max-cost');
  const maxCostUsd = cost === undefined ? undefined : Number(cost);
  if (maxCostUsd !== undefined && (!Number.isFinite(maxCostUsd) || maxCostUsd <= 0)) {
    throw usageError('--max-cost must be a number of dollars above 0');
  }
  return {
    text: text[0] as string,
    checks: flagValue(rest, '--checks'),
    quick: rest.includes('--quick'),
    maxAttempts,
    maxCostUsd,
  };
}

/** Read, parse and validate a `--checks` file. Only `checkCreatorSpec`'s output is ever saved. */
async function readCreatorSpec(
  path: string,
  verify: boolean | undefined,
  run: GoalsRunFace,
  limits: { maxAttempts: number | undefined; maxCostUsd: number | undefined },
): Promise<NonNullable<CreateGoalInput['verifierSpec']>> {
  const raw = await run.readFile(path, MAX_CHECKS_FILE_BYTES);
  if (raw.length > MAX_CHECKS_FILE_BYTES) {
    throw usageError(`${path} is larger than ${MAX_CHECKS_FILE_BYTES / KIB} KiB`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    throw usageError(`${path} is not JSON: ${err instanceof Error ? err.message : String(err)}`);
  }
  const checked = checkCreatorSpec(parsed, {
    configuredDrivers: run.configuredDrivers,
    verifies: run.verifies(run.personalityId),
    hasAcceptanceCriteria: false,
    verify,
    skip: run.creatorSkipReason?.({
      origin: 'cli',
      ...(limits.maxAttempts !== undefined ? { maxAttempts: limits.maxAttempts } : {}),
      ...(limits.maxCostUsd !== undefined ? { maxCostUsd: limits.maxCostUsd } : {}),
    }),
  });
  if (checked.ok) return checked.spec;
  const r = checked.refusal;
  if (r.code === 'verifier_off') {
    throw new EthosError({
      code: 'NOT_CONFIGURED',
      cause: r.message,
      action: 'Create the goal without --checks, or enable goals.verifier.mode.',
    });
  }
  const issues =
    r.code === 'invalid'
      ? `: ${r.issues
          .slice(0, 10)
          .map((i) => `${oneLine(i.path || '(spec)')}: ${oneLine(i.message)}`)
          .join('; ')}`
      : '';
  throw new EthosError({
    code: 'INVALID_INPUT',
    cause: `${r.message}${issues}`,
    action: 'Fix the checks file, or create the goal without --checks.',
  });
}

/** What to run next for a goal that stopped, or the verification level of one that finished. */
function nextStep(g: Goal): string {
  if (g.status === 'awaiting_approval') return `Review the checks: ethos goals checks ${g.id}`;
  if (g.status === 'needs_review') return `Review it: ethos goals review ${g.id}`;
  if (g.status === 'interrupted' || g.status === 'needs_clarification') {
    return 'It is waiting on you: resume it from the web UI or /goal resume in `ethos chat`.';
  }
  return g.verificationLevel ? `Verification: ${g.verificationLevel}` : '';
}

/** `create "<text>" [--checks <file>] [--quick] ...`: create a goal and run it in the foreground (see header). */
async function runCreate(
  rest: readonly string[],
  json: boolean,
  d: GoalsCommandDeps,
): Promise<number> {
  const run = d.run;
  if (!run) {
    throw new EthosError({
      code: 'NOT_CONFIGURED',
      cause: 'Goal creation is not available: this host composed no goal runner.',
      action: 'Run `ethos goals create` from a host with goals enabled.',
    });
  }
  const o = parseCreate(rest);
  const verify = o.quick ? false : undefined;
  if (!run.canExecute()) {
    throw new EthosError({
      code: 'NOT_CONFIGURED',
      cause: GOAL_EXECUTION_UNAVAILABLE,
      action: 'Finish setup so an agent loop is available, then create the goal again.',
    });
  }
  const verifierSpec =
    o.checks === undefined ? undefined : await readCreatorSpec(o.checks, verify, run, o);
  const goal = run.create({
    userId: 'default-user',
    personalityId: run.personalityId,
    origin: 'cli',
    title: o.text.slice(0, 80),
    goalText: o.text,
    ...(verify === false ? { verify } : {}),
    ...(verifierSpec ? { verifierSpec } : {}),
    ...(o.maxAttempts !== undefined ? { maxAttempts: o.maxAttempts } : {}),
    ...(o.maxCostUsd !== undefined ? { maxCostUsd: o.maxCostUsd } : {}),
  });
  if (!json) d.out(`Goal created: ${goal.id}`);
  await run.startGoal(goal.id);
  await run.whenIdle();
  const end = d.store.get(goal.id) ?? goal;
  if (json) {
    d.out(
      JSON.stringify({
        ok: true,
        goal: { id: end.id, status: end.status, verificationLevel: end.verificationLevel ?? null },
      }),
    );
  } else {
    d.out(`Goal ${end.id}  "${oneLine(end.title)}"  ${end.status}`);
    const next = nextStep(end);
    if (next) d.out(next);
  }
  return end.status === 'failed' ? 1 : 0;
}

/** Run one subcommand and return its exit code. Bad input throws `EthosError`; a review refusal is an exit code. */
export async function runGoalsCommand(
  argv: readonly string[],
  d: GoalsCommandDeps,
): Promise<number> {
  const { json, args } = splitJson(argv);
  const [sub, goalId] = args;
  if (!sub) throw usageError('missing subcommand');
  const SUBS = ['create', 'checks', 'approve', 'reject', 'review', 'reopen', 'evidence', 'metrics'];
  if (!SUBS.includes(sub)) {
    throw usageError(`unknown subcommand "${sub}"`);
  }
  if (sub === 'metrics') return await runMetrics(args.slice(1), json, d);
  if (sub === 'create') return await runCreate(args.slice(1), json, d);
  if (sub === 'evidence' && goalId === 'prune')
    return await runEvidencePrune(args.slice(2), json, d);
  if (sub === 'checks' && goalId === 'draft') return await runChecksDraft(args[2], json, d);
  if (!goalId || goalId.startsWith('--')) throw usageError('missing goal id');
  const rest = args.slice(2);
  try {
    if (sub === 'review') return await runReview(goalId, rest, json, d);
    if (sub === 'reopen') return await runReopen(goalId, rest, json, d);
    if (sub === 'evidence') return await runEvidence(goalId, rest, json, d);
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
    const unverified = rest.includes('--unverified');
    const goal = await d.review.rejectDraft({
      goalId,
      reason: flagValue(rest, '--reason') ?? '',
      runUnverified: unverified,
      actor: 'cli',
      via: 'cli',
    });
    d.out(
      json
        ? goalJson(goal)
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
      cause: 'Goal review is not available: this host composed no goal store.',
      action:
        'Run `ethos goals` from a host with goals enabled; approving new checks needs goals.verifier.mode set to optional or required.',
    });
  }
  const code = await runGoalsCommand(argv, deps);
  if (code !== 0) process.exitCode = code;
}
