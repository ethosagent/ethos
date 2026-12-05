import type { AskResult } from '@ethosagent/goal-runner';
import {
  GOAL_LIVE_STATUSES,
  type GoalStatus,
  type GoalStore,
  type GoalVerificationStore,
} from '@ethosagent/types';
import { ReviewServiceError, readReview } from '@ethosagent/wiring';
import {
  approveShownDraft,
  checkWarnings,
  formatChecks,
  type GoalReviewCliPort,
  lockedLine,
  readDraft,
} from './goal-checks';
import { formatReview, isReviewDecision, reviewOutcome } from './goal-review-cli';

/**
 * A loop's goal store and the executor `createAgentLoop` built with it
 * (`CreateAgentLoopResult.goals`) — what `ethos chat`'s `/goal` drives (threaded
 * through `resolveActiveLoop`) and what onboarding serve late-binds
 * (lib/late-goals.ts). Structural so apps/ethos never names the concrete
 * runner; `GoalRunner` satisfies it. Borrowed — never closed here.
 */
export interface LoopGoals {
  store: GoalStore;
  executor: {
    /** `GoalRunner.canExecute`: true only when a loop-bearing `runAttempt` is wired. */
    canExecute(): boolean;
    startGoal(goalId: string): Promise<void>;
    steer(goalId: string, message: string): boolean;
    /** `GoalRunner.ask`: one `steer` carrying a question (extensions/goal-runner/src/ask.ts). */
    ask?(goalId: string, text: string): AskResult;
    /** `GoalRunner.answer`: the goal's reply to question `qid`, or null. */
    answer?(goalId: string, qid: string): string | null;
    cancel(goalId: string): boolean;
    resume(goalId: string): Promise<boolean>;
  };
  /** Draft and lock reads for `/goal checks`. Absent: approval is not available in this session. */
  verification?: Pick<GoalVerificationStore, 'latestDraft' | 'getLock' | 'listEvidence'>;
  /** The one `GoalReviewService`, composed by wiring (Task D4). Absent: `/goal approve` says so. */
  review?: GoalReviewCliPort;
  /** Docker reachable now. Absent: `/goal checks` cannot warn that sandboxed checks are unverifiable. */
  dockerAvailable?: () => Promise<boolean>;
  /** Ids of checks that already pass on the untouched workspace; D4 supplies it. */
  alreadyPassing?: (goalId: string) => readonly string[];
}

export interface GoalSlashDeps {
  goals: LoopGoals;
  personalityId: string;
  out: (s: string) => void;
  c: { reset: string; dim: string; green: string; red: string; yellow: string };
  /** Test seam for `/goal ask`'s bounded wait; production uses the constants below. */
  askWait?: { waitMs?: number; pollMs?: number; sleep?: (ms: number) => Promise<void> };
}

/** How long `/goal ask` waits for the answer. A constant, not a config key
 *  (pinned by lib/__tests__/goal-slash-ask.test.ts). */
export const GOAL_ASK_WAIT_MS = 120_000;
export const GOAL_ASK_POLL_MS = 1000;
const APPROVAL_UNAVAILABLE = 'Approving checks is not available in this session.';
const ASK_USAGE = 'Usage: /goal ask <id> "<question>"';
const LIVE_STATUSES: ReadonlySet<string> = new Set<GoalStatus>(GOAL_LIVE_STATUSES);

/** `/goal ask <id> "<question>"` (quotes optional): one `executor.ask`, then poll for the reply. */
async function runGoalAsk(arg: string, deps: GoalSlashDeps): Promise<void> {
  const { goals, out, c } = deps;
  const m = /^ask\s+(\S+)\s+([\s\S]+)$/i.exec(arg);
  const goalId = m?.[1];
  const text = m?.[2]
    ?.trim()
    .replace(/^(["'])([\s\S]*)\1$/, '$2')
    .trim();
  if (!goalId || !text) {
    out(`${c.yellow}${ASK_USAGE}${c.reset}\n`);
    return;
  }
  const { ask, answer: readAnswer } = goals.executor;
  if (!ask || !readAnswer) {
    out(`${c.red}Asking a goal is not available in this session.${c.reset}\n`);
    return;
  }
  const res = ask.call(goals.executor, goalId, text);
  if (!res.ok) {
    out(
      res.reason === 'question-pending'
        ? `${c.yellow}Question ${res.qid} is still unanswered; wait for its answer before asking again.${c.reset}\n`
        : `${c.yellow}Cannot ask goal ${goalId}: it is not running.${c.reset}\n`,
    );
    return;
  }
  out(`${c.dim}Question ${res.qid} sent; waiting for the answer...${c.reset}\n`);
  const waitMs = deps.askWait?.waitMs ?? GOAL_ASK_WAIT_MS;
  const pollMs = deps.askWait?.pollMs ?? GOAL_ASK_POLL_MS;
  const sleep =
    deps.askWait?.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  for (let waited = 0; waited <= waitMs; waited += pollMs) {
    const answer = readAnswer.call(goals.executor, goalId, res.qid);
    if (answer !== null) {
      out(`${c.green}Answer:${c.reset} ${answer}\n`);
      return;
    }
    const status = goals.store.get(goalId)?.status;
    if (!status || !LIVE_STATUSES.has(status)) break;
    await sleep(pollMs);
  }
  out(`${c.yellow}No answer yet; \`/goal status\` to check later${c.reset}\n`);
}

const APPROVE_USAGE = '/goal approve <id> <rev> <sha8>';

/** `/goal checks <id>` and `/goal approve <id> <rev> <sha8>`: the chat face of `ethos goals`. */
async function runGoalChecksSlash(sub: 'checks' | 'approve', parts: string[], deps: GoalSlashDeps) {
  const { goals, out, c } = deps;
  const goalId = parts[1];
  const rev = Number(parts[2]);
  const sha = parts[3];
  const approveArgsOk =
    Number.isInteger(rev) && rev >= 1 && sha !== undefined && /^[0-9a-f]{8,64}$/i.test(sha);
  if (!goalId || (sub === 'approve' && !approveArgsOk)) {
    out(
      `${c.yellow}Usage: /goal ${sub === 'checks' ? 'checks <id>' : APPROVE_USAGE.slice(6)} (the sha is at least 8 hex characters)${c.reset}\n`,
    );
    return;
  }
  if (!goals.verification || (sub === 'approve' && !goals.review)) {
    out(`${c.red}${APPROVAL_UNAVAILABLE}${c.reset}\n`);
    return;
  }
  const { verification } = goals;
  const reader = {
    get: (id: string) => goals.store.get(id),
    latestDraft: (id: string) => verification.latestDraft(id),
    getLock: (id: string) => verification.getLock(id),
  };
  try {
    if (sub === 'checks') {
      const { goal, draft } = readDraft(reader, goalId);
      const warnings = await checkWarnings(draft, {
        dockerAvailable: goals.dockerAvailable ?? (async () => true),
        store: goals.store,
        ...(goals.alreadyPassing ? { alreadyPassing: goals.alreadyPassing } : {}),
      });
      for (const l of formatChecks(goal, draft, warnings)) out(`${l}\n`);
      out(
        `${c.dim}Approve with: /goal approve ${goalId} ${draft.rev} ${draft.draftSha256.slice(0, 8)}${c.reset}\n`,
      );
      return;
    }
    if (!goals.review || !sha) return;
    const lock = await approveShownDraft(
      { store: reader, review: goals.review },
      { goalId, shaPrefix: sha, rev, acknowledgeWeak: false },
    );
    out(`${c.green}${lockedLine(lock)}${c.reset}\n`);
  } catch (err) {
    if (!(err instanceof ReviewServiceError)) throw err;
    out(
      `${c.yellow}${err.message}${err.code === 'weak_spec' ? ' (use `ethos goals approve <id> --rev <n> --sha <prefix> --ack-weak`)' : ''}${c.reset}\n`,
    );
  }
}

const REVIEW_USAGE = 'Usage: /goal review <id> [accept|reject|retry] [note]';

/** `/goal review <id>` shows a needs_review goal; `/goal review <id> accept|reject|retry [note]` decides it. */
async function runGoalReviewSlash(parts: string[], deps: GoalSlashDeps): Promise<void> {
  const { goals, out, c } = deps;
  const [, goalId, word, ...noteWords] = parts;
  if (!goalId || (word !== undefined && !isReviewDecision(word))) {
    out(`${c.yellow}${REVIEW_USAGE}${c.reset}\n`);
    return;
  }
  const { review, verification } = goals;
  if (!review || !verification) {
    out(`${c.red}Reviewing goals is not available in this session.${c.reset}\n`);
    return;
  }
  try {
    if (word === undefined) {
      const view = readReview(
        {
          get: (id) => goals.store.get(id),
          getAttempts: (id) => goals.store.getAttempts(id),
          getEvents: (id) => goals.store.getEvents(id),
          listEvidence: (id, o) => verification.listEvidence(id, o),
        },
        goalId,
      );
      const goal = goals.store.get(goalId);
      review.markReviewStarted(goalId, 'cli');
      if (goal) {
        const hint = `/goal review ${goalId} accept|reject|retry [note]`;
        for (const l of formatReview(goal, view, hint)) out(`${l}\n`);
      }
      return;
    }
    const goal = await review.decideReview({
      goalId,
      kind: word,
      note: noteWords.join(' '),
      actor: 'cli',
      via: 'cli',
    });
    out(`${c.green}${reviewOutcome(goal, word)}${c.reset}\n`);
  } catch (err) {
    if (!(err instanceof ReviewServiceError)) throw err;
    out(`${c.yellow}${err.message}${c.reset}\n`);
  }
}

/** Refusal printed instead of creating (or resuming) a goal nothing would run. */
export const GOAL_EXECUTION_UNAVAILABLE =
  'Goal execution is not available in this session — nothing would run the goal.';

/**
 * `/goal <text>` and `/goal cancel|resume|steer|ask|checks|approve|review <id> [message]`. Those seven are
 * reserved first words (limitation, nothing escapes them: there is no `/goal new` and no quoting), so
 * goal text that begins with one of them cannot be created from chat; start it with another word, or
 * create it on the web or `ethos goals`. Create and
 * resume check `canExecute()` first and refuse without touching the store, so
 * a goal is never left `running` with nothing executing it — the same rule as
 * apps/web-api `GoalsService.requireExecution`. Pinned by
 * lib/__tests__/goal-slash.test.ts.
 */
export async function runGoalSlash(arg: string, deps: GoalSlashDeps): Promise<void> {
  const { goals, out, c } = deps;
  if (!arg) {
    out(
      `${c.dim}Usage: /goal [--quick] <description> | /goal cancel|resume|steer|ask|checks <id> [message] | /goal approve <id> <rev> <sha8> | /goal review <id> [accept|reject|retry] [note]${c.reset}\n`,
    );
    return;
  }
  const subParts = arg.split(/\s+/);
  const sub = subParts[0]?.toLowerCase();

  if (sub === 'ask') {
    await runGoalAsk(arg, deps);
    return;
  }

  // `review` is a subcommand only before a goal id (`g_...`), so goal text like "Review this repository" still creates a goal.
  if (sub === 'review' && /^review\s+g_\S+/i.test(arg)) {
    await runGoalReviewSlash(subParts, deps);
    return;
  }

  if (sub === 'checks' || sub === 'approve') {
    await runGoalChecksSlash(sub, subParts, deps);
    return;
  }

  if (sub === 'cancel' || sub === 'resume' || sub === 'steer') {
    const goalId = subParts[1];
    if (!goalId) {
      out(`${c.yellow}Usage: /goal ${sub} <goal-id>${c.reset}\n`);
      return;
    }
    if (sub === 'cancel') {
      const ok = goals.executor.cancel(goalId);
      out(
        ok
          ? `${c.green}Goal cancelled.${c.reset}\n`
          : `${c.yellow}Cannot cancel goal ${goalId}.${c.reset}\n`,
      );
    } else if (sub === 'resume') {
      if (!goals.executor.canExecute()) {
        out(`${c.red}${GOAL_EXECUTION_UNAVAILABLE}${c.reset}\n`);
        return;
      }
      const ok = await goals.executor.resume(goalId);
      out(
        ok
          ? `${c.green}Goal resumed.${c.reset}\n`
          : `${c.yellow}Cannot resume goal ${goalId}.${c.reset}\n`,
      );
    } else {
      const msg = subParts.slice(2).join(' ');
      if (!msg) {
        out(`${c.yellow}Usage: /goal steer <id> <message>${c.reset}\n`);
        return;
      }
      const ok = goals.executor.steer(goalId, msg);
      out(
        ok
          ? `${c.dim}Steer sent.${c.reset}\n`
          : `${c.yellow}Cannot steer goal ${goalId}.${c.reset}\n`,
      );
    }
    return;
  }

  // Default: create a new goal — only when something will actually run it.
  if (!goals.executor.canExecute()) {
    out(`${c.red}${GOAL_EXECUTION_UNAVAILABLE}${c.reset}\n`);
    return;
  }
  // `--quick`: skip verification for this goal (`CreateGoalInput.verify: false`).
  const stripped = arg.replace(/^--quick(?:\s+|$)/, '');
  const quick = stripped !== arg;
  const text = quick ? stripped.trim() : arg;
  if (!text) {
    out(`${c.yellow}Usage: /goal --quick <description>${c.reset}\n`);
    return;
  }
  const goal = goals.store.create({
    userId: 'default-user',
    personalityId: deps.personalityId,
    origin: 'cli',
    title: text.slice(0, 80),
    goalText: text,
    ...(quick ? { verify: false } : {}),
  });
  out(`${c.green}Goal created: ${goal.id}${c.reset}\n`);
  out(`${c.dim}  "${goal.goalText}"${c.reset}\n`);
  out(`${c.dim}  Status: ${goal.status} · /goals to list${c.reset}\n`);
  await goals.executor.startGoal(goal.id);
}

/** `/goals` — the ten most recent goals, read from the same store the executor writes. */
export function runGoalsSlash(deps: Omit<GoalSlashDeps, 'personalityId'>): void {
  const { goals, out, c } = deps;
  const list = goals.store.list({ limit: 10 });
  if (list.length === 0) {
    out(`${c.dim}No goals yet. Use /goal <text> to create one.${c.reset}\n`);
    return;
  }
  out(`${c.dim}Recent goals:${c.reset}\n`);
  for (const g of list) {
    const status =
      g.status === 'completed'
        ? `${c.green}${g.status}${c.reset}`
        : g.status === 'failed'
          ? `${c.red}${g.status}${c.reset}`
          : `${c.dim}${g.status}${c.reset}`;
    const title = g.title.length > 50 ? `${g.title.slice(0, 50)}...` : g.title;
    out(
      `  ${c.dim}${g.id.slice(0, 8)}${c.reset}  ${status}  ${c.dim}${g.verificationLevel ?? '—'}${c.reset}  ${title}\n`,
    );
  }
}
