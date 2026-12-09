// Prompt text of a goal run: the goal spec rendering and the static system-prompt directives.
//
// Split out of index.ts to hold the source-size gate; the text is unchanged. Static text only: the prompt prefix
// stays cacheable, pinned by packages/core/src/__tests__/prompt-prefix-stability.test.ts.
import type { Goal } from '@ethosagent/types';
import type { GoalRunnerVerifierMode } from './config';
import type { GoalVerifierPort } from './verifier-port';

const VERIFIED_CHECKS_NOTE =
  'Checks are run by the goal runner in a separate sandbox after you call goal_complete; locked test files will be restored.';

/** Follows the approved checks in the attempt prompt: a plan drafted before approval may still say "wait for approval". */
const APPROVED_CHECKS_DIRECTIVE =
  'These checks are approved and locked. Approval is done: start the work now, skip any plan step that waits for approval, and call goal_complete when finished.';

/** Injected into the goal session's system prompt so the agent never blocks on a
 *  user. A goal is fire-and-forget — there is no interactive user to answer. */
export const GOAL_AUTONOMY_DIRECTIVE =
  'This is an autonomous goal run with no interactive user available. Do NOT ask ' +
  'questions or request clarification. Make reasonable assumptions, decide, and ' +
  'proceed. If information is missing, pick a sensible default and state the ' +
  'assumption in your output.';

/** Injected into the planning session's system prompt. Constrains the planning
 *  turn to investigation + a written plan — no execution, no mutations. */
export const GOAL_PLANNING_DIRECTIVE =
  'You are in the PLANNING phase of an autonomous goal run. Nothing has been ' +
  'executed yet. Investigate as much as you need using your read-only tools ' +
  '(reading files, searching, web lookups) — but do NOT make any changes: this ' +
  'phase is planning only. Produce a concise, actionable PLAN in markdown with ' +
  'numbered steps toward the goal, the key assumptions you are making, and the ' +
  'main risks. Output only the plan.';

/**
 * Part of the planning directive for every goal. Static text (same for every goal): the prompt prefix stays
 * cacheable, pinned by packages/core/src/__tests__/prompt-prefix-stability.test.ts. The mission steps it
 * refers to arrive in the goal text (`buildGoalBrief`, extensions/mission-runner), never here.
 */
export const GOAL_CONTINUITY_PARAGRAPH =
  'The first plan step is always: inspect the existing repository and verify that what is already ' +
  'there builds and runs, before changing anything. Never plan to recreate work the repository ' +
  'already has. When the goal text contains numbered steps (Step 1, Step 2, ...), the plan follows ' +
  'them in order and keeps them prescriptive, adding only what is missing (exact commands, files).';

/**
 * Follows the drafting paragraph (verifier on: the planner runs commands to find the checks). Static text. A goal runs unattended, so the approval gate refuses
 * these command forms (apps/web-api `approval-hook.ts`, the unattended branch); the planner is told the way that works.
 */
export const GOAL_UNATTENDED_COMMANDS_PARAGRAPH =
  'No one is watching this goal, so commands that need a person are refused: inline interpreter eval ' +
  '(`node -e`, `python -c`), `sh -c`, and `$(…)` or backtick command substitution. Write a script ' +
  'file with the file-write tool and run it with a plain command (`node check.mjs`) instead.';

/**
 * Appended to the planning directive when `verifierMode` is not `off`. Static
 * text (same for every goal): the prompt prefix stays cacheable, pinned by
 * packages/core/src/__tests__/prompt-prefix-stability.test.ts. The tool it
 * names is `goal_propose_checks` (extensions/tools-goals).
 */
export const GOAL_DRAFTING_PARAGRAPH =
  'You MUST call `goal_propose_checks` before you end this turn: a planning turn that ends without ' +
  'calling it leaves the goal with no checks, and the goal cannot start. Call it with executable checks that ' +
  'would FAIL now and PASS when the goal is done, plus rubric items for what ' +
  'a script cannot check. Find the real test files and commands with your ' +
  'read-only tools. At least one check must be STRONG, one of: a test or command check with `baseline: fail_to_pass` ' +
  'that locks at least one existing test file in lockFiles (the runner runs it before any work, and it counts as ' +
  'strong only if it fails there); a test check with a JUnit report (the check run command must itself write the ' +
  'report to /out/junit.xml: for jest-junit set JEST_JUNIT_OUTPUT_FILE=/out/junit.xml, for vitest pass ' +
  '--reporter=junit --outputFile.junit=/out/junit.xml; a report anywhere else counts as missing); a command check with a stdout matcher on output ' +
  'the goal itself specifies; an http check with expectStatus. A bare exit code with neither is weak. Judge a test run by its exit ' +
  "code or its JUnit report, never by the test reporter's summary text such as `# fail 0` or " +
  '`ℹ fail 0`: that text differs between reporters and runtime versions. Match output only for ' +
  'what the goal itself says the program prints. Checks run on a FRESH checkout with no installed dependencies, so a ' +
  'check that installs packages (npm ci, npm install, pnpm install, pip install, cargo fetch) ' +
  'must declare `network: egress`; with `network: none` the install fails offline and the check ' +
  'can never pass. When the repository has a lockfile, install the way CI does, from the lockfile: ' +
  '`npm ci` (package-lock.json), `pnpm install --frozen-lockfile` (pnpm-lock.yaml) or ' +
  '`yarn install --frozen-lockfile` (yarn.lock); `npm install` accepts a lock file out of sync ' +
  'with package.json that CI then rejects. The check sandbox runs without root, and the Playwright image already ' +
  "has the browsers' system dependencies: never use `--with-deps`, `apt-get` or `sudo` in a check " +
  '(`npx playwright install chromium` is enough). lockFiles lists only existing test files or fixtures that a check runs and ' +
  'the goal must not change; never lock README or docs just to satisfy validation, and never ' +
  'lock a file the goal will create, such as a lockfile in a new project; a test check may ' +
  'lock nothing when its tests are written by this goal, but then it is strong only with a JUnit report written to /out/junit.xml. A person approves the checks before any work starts, and ' +
  'the runner, not you, runs them afterwards. Write the plan for the run that ' +
  'starts once they are approved: the plan describes the work AFTER approval, ' +
  'never a step that waits for approval.';

/**
 * Render the goal spec into prompt text. Used as BOTH the first message and
 * the before_prompt_build prepend so the agent always sees the goal + criteria.
 * Once a plan exists it is appended so attempt 1 and every retry see it.
 */
export function renderGoalPrompt(goal: Goal, verifier: GoalVerifierPort | undefined): string {
  const spec = goal.acceptanceCriteria;
  let base: string;
  if (!spec) {
    base = `Goal: ${goal.goalText}`;
  } else {
    const lines: string[] = [`Goal: ${goal.goalText}`, '', 'Acceptance criteria:'];
    for (const check of spec.checks ?? []) {
      lines.push(`- ${check.description}`);
    }
    for (const item of spec.rubric ?? []) {
      lines.push(`- ${item.description} (weight ${item.weight})`);
    }
    lines.push(`Threshold: ${spec.threshold}`);
    base = lines.join('\n');
  }
  if (goal.planMd) {
    // A plan that opens with its own "Plan" heading keeps it: no second one above it.
    base += /^#{1,6}\s+plan\b/i.test(goal.planMd)
      ? `\n\n${goal.planMd}`
      : `\n\n## Plan\n${goal.planMd}`;
  }
  // Last, after the static prefix. The lock is write-once, so this text is fixed for the goal.
  const approved = verifier?.approvedCheckDescriptions(goal) ?? [];
  if (approved.length > 0) {
    base += `\n\n## Verified checks\n${approved.map((d) => `- ${d}`).join('\n')}\n${VERIFIED_CHECKS_NOTE}\n${APPROVED_CHECKS_DIRECTIVE}`;
  }
  return base;
}

/** The planning directive; the drafting paragraph is added only when the verifier is on. */
export function planningDirective(verifierMode: GoalRunnerVerifierMode): string {
  const base = `${GOAL_PLANNING_DIRECTIVE}\n\n${GOAL_CONTINUITY_PARAGRAPH}`;
  // Mode off stays byte-equal to the pre-drafting prompt (drafting.test.ts, "mode off: planning prompt unchanged").
  return verifierMode === 'off'
    ? base
    : `${base}\n\n${GOAL_DRAFTING_PARAGRAPH}\n\n${GOAL_UNATTENDED_COMMANDS_PARAGRAPH}`;
}

/**
 * Render the planning turn's first message: the goal spec plus a directive to
 * produce the plan. When the goal has no acceptanceCriteria, the model is also
 * asked to describe, in free-form markdown, how completion will be judged
 * (structured AcceptanceSpec auto-drafting is deferred to a follow-up).
 */
export function renderPlanPrompt(
  goal: Goal,
  verifier: GoalVerifierPort | undefined,
  verifierMode: GoalRunnerVerifierMode,
): string {
  const lines: string[] = [renderGoalPrompt(goal, verifier), '', planningDirective(verifierMode)];
  if (!goal.acceptanceCriteria) {
    lines.push(
      '',
      'This goal has no explicit acceptance criteria. Include a "## Success ' +
        'criteria" section describing, in plain markdown, how you will judge that ' +
        'the goal is complete.',
    );
  }
  return lines.join('\n');
}
