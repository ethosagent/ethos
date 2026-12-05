import type {
  AcceptanceCheck,
  AcceptanceSpec,
  CriterionResult,
  Goal,
  Verdict,
  VerificationLevel,
} from '@ethosagent/types';
import { weightedScore } from '@ethosagent/types';

export interface JudgeInput {
  output: string;
  spec: AcceptanceSpec;
  /** The goal text, handed to `judgeCheck` so it can read a check in context. */
  goalText?: string;
}

export interface CheckJudgeInput {
  check: AcceptanceCheck;
  goalText: string;
  output: string;
}

export interface CheckJudgeResult {
  pass: boolean;
  evidence: string;
}

/**
 * Decides whether an attempt's output demonstrates a command-less check is MET.
 * Injected at construction (`GoalRunnerConfig.judgeCheck`); production wiring
 * binds `createLLMCheckJudge` (./llm-check-judge). A throw is a fail-closed
 * `pass: false` in `judge()` below, never an exception out of it.
 */
export type CheckJudge = (input: CheckJudgeInput) => Promise<CheckJudgeResult>;

export interface CommandResult {
  code: number;
  stdout: string;
  stderr: string;
}

export interface JudgeOptions {
  /**
   * Runs a check's `command`. The judge has no shell of its own (S1, plan
   * openclaw-2026.9.6-gaps): production injects the executor
   * `createAcceptanceCheckExecutor` builds in packages/wiring, which refuses a
   * personality without `terminal`, applies the hardline, deny-rule and
   * approval checks the `terminal` tool's path crosses, and runs the command on
   * the personality's resolved execution backend. Absent → every command check
   * fails with {@link NO_EXECUTOR_EVIDENCE}; nothing runs.
   */
  execCommand?: (command: string) => Promise<CommandResult>;
  /**
   * Judge for checks with no `command`. Absent (tests, standalone), such a
   * check falls back to a verbatim substring match of its description against
   * the output, marked `method: 'substring'`.
   */
  judgeCheck?: CheckJudge;
}

/**
 * The criterion a spec with no checks and no rubric is judged against. Without
 * it `judge()` scored an empty spec 1 with every (zero) check passed, so any
 * attempt output converged. Pinned by __tests__/judge.test.ts ('empty spec').
 */
export const IMPLICIT_GOAL_CHECK: AcceptanceCheck = {
  id: 'goal',
  description: 'The goal as stated is fully achieved',
};

const EVIDENCE_SNIPPET_CHARS = 200;

/** Why a command check failed when no executor was injected. */
export const NO_EXECUTOR_EVIDENCE = 'no execution backend is wired for command checks';

function snippet(text: string): string {
  return text.trim().slice(0, EVIDENCE_SNIPPET_CHARS);
}

function refuseCommand(): Promise<CommandResult> {
  return Promise.reject(new Error(NO_EXECUTOR_EVIDENCE));
}

async function runCommandCheck(
  check: { id: string; description: string; command: string },
  execCommand: (command: string) => Promise<CommandResult>,
): Promise<CriterionResult> {
  try {
    const { code, stdout, stderr } = await execCommand(check.command);
    if (code === 0) {
      const out = snippet(stdout);
      return {
        id: check.id,
        pass: true,
        evidence: out ? `command exited 0: ${out}` : 'command exited 0',
        method: 'command',
      };
    }
    const detail = snippet(stderr) || snippet(stdout);
    return {
      id: check.id,
      pass: false,
      evidence: detail ? `command exited ${code}: ${detail}` : `command exited ${code}`,
      gap: check.description,
      method: 'command',
    };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return {
      id: check.id,
      pass: false,
      evidence: `command failed: ${snippet(message)}`,
      gap: check.description,
      method: 'command',
    };
  }
}

/** Settle a command-less check through the injected judge. Fails CLOSED: a
 *  judge that throws (provider error, timeout) is a failed check, not a pass. */
async function runJudgedCheck(
  check: AcceptanceCheck,
  goalText: string,
  output: string,
  judgeCheck: CheckJudge,
): Promise<CriterionResult> {
  let pass: boolean;
  let evidence: string;
  try {
    ({ pass, evidence } = await judgeCheck({ check, goalText, output }));
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    pass = false;
    evidence = `judge unavailable: ${snippet(message)}`;
  }
  return {
    id: check.id,
    pass,
    evidence,
    ...(pass ? {} : { gap: check.description }),
    method: 'llm',
  };
}

/**
 * Run mechanical checks and score rubric items.
 * Checks with a `command` run it through `opts.execCommand` and pass iff it
 * exits 0 (a refusal or timeout fails the check with the reason as evidence);
 * commands run sequentially since they may touch shared state. Checks without
 * a command go to the injected `judgeCheck` (fail-closed); without one they
 * fall back to a substring match against the attempt output, marked
 * `method: 'substring'`.
 * Each rubric item goes through the same `judgeCheck` (fail-closed): met scores
 * 1, not met scores 0, `method: 'llm'`. With no judge wired a rubric item scores
 * 0 with evidence "no rubric judge wired" — never a placeholder, so an unjudged
 * rubric cannot converge. Pinned by __tests__/judge.test.ts ('rubric items').
 *
 * A spec with no checks and no rubric is NOT vacuously met: it is judged as one
 * implicit check, `IMPLICIT_GOAL_CHECK` ("the goal as stated is fully
 * achieved"), through `judgeCheck`. With no judge wired that check fails — the
 * substring fallback would let an output that merely quotes the sentence pass.
 */
export async function judge(input: JudgeInput, opts?: JudgeOptions): Promise<Verdict> {
  const execCommand = opts?.execCommand ?? refuseCommand;
  const results: CriterionResult[] = [];

  if (input.spec.checks.length === 0 && input.spec.rubric.length === 0) {
    const check = IMPLICIT_GOAL_CHECK;
    const result = opts?.judgeCheck
      ? await runJudgedCheck(check, input.goalText ?? '', input.output, opts.judgeCheck)
      : {
          id: check.id,
          pass: false,
          evidence:
            'no acceptance criteria and no check judge wired: the goal cannot be verified, so it is not met',
          gap: check.description,
          // No judge, no progress signal — the same standing as the substring
          // fallback, so `isPlateau` never reads a flat 0 as a plateau.
          method: 'substring' as const,
        };
    return { score: result.pass ? 1 : 0, perCriterion: [result] };
  }

  for (const check of input.spec.checks) {
    const command = check.command;
    if (command) {
      results.push(await runCommandCheck({ ...check, command }, execCommand));
      continue;
    }
    if (opts?.judgeCheck) {
      results.push(
        await runJudgedCheck(check, input.goalText ?? '', input.output, opts.judgeCheck),
      );
      continue;
    }
    const pass = input.output.toLowerCase().includes(check.description.toLowerCase());
    results.push({
      id: check.id,
      pass,
      evidence: pass ? `check passed: ${check.description}` : `check failed: ${check.description}`,
      gap: pass ? undefined : check.description,
      method: 'substring',
    });
  }

  for (const rubric of input.spec.rubric) {
    if (!opts?.judgeCheck) {
      results.push({
        id: rubric.id,
        score: 0,
        evidence: 'no rubric judge wired',
        gap: rubric.description,
      });
      continue;
    }
    const judged = await runJudgedCheck(
      { id: rubric.id, description: rubric.description },
      input.goalText ?? '',
      input.output,
      opts.judgeCheck,
    );
    const score = judged.pass ? 1 : 0;
    results.push({
      id: rubric.id,
      score,
      evidence: judged.evidence,
      ...(score < input.spec.threshold ? { gap: rubric.description } : {}),
      method: 'llm',
    });
  }

  const score = weightedScore(
    input.spec.rubric.map((r) => ({
      weight: r.weight,
      score: results.find((cr) => cr.id === r.id)?.score ?? 0,
    })),
    1,
  );

  const allChecksPassed = input.spec.checks.every((c) => {
    const result = results.find((cr) => cr.id === c.id);
    return result?.pass === true;
  });

  return {
    score: allChecksPassed ? score : 0,
    perCriterion: results,
  };
}

export function isConverged(verdict: Verdict, threshold: number): boolean {
  const allChecksPassed = verdict.perCriterion
    .filter((c) => c.pass !== undefined)
    .every((c) => c.pass === true);
  return allChecksPassed && verdict.score >= threshold;
}

/**
 * The level of a goal that finishes with no lock (decisions P30). With the verifier active (composed and
 * mode not `off`) such a goal was skipped, so it is `unverified` even when planning left legacy
 * acceptance criteria. `legacy` is only the old path: criteria judged by `judge()` with the verifier off.
 * Null criteria are always `unverified`. Pinned by __tests__/verification-level.test.ts.
 */
export function unlockedLevel(
  goal: Goal,
  verifier: unknown,
  mode: 'off' | 'optional' | 'required',
): VerificationLevel {
  return (verifier !== undefined && mode !== 'off') || goal.acceptanceCriteria === null
    ? 'unverified'
    : 'legacy';
}
