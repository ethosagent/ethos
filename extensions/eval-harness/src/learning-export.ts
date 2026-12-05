import type { CheckerSpec } from './checkers';
import { AnswerRunSchema } from './checkers/answer';
import type { LoadedBank, LoadedTask } from './suite/loader';

const LEARNING_CHECKER_KINDS = new Set(['answer', 'tool', 'rubric']);

function isLearningChecker(checker: CheckerSpec): boolean {
  if (checker.all !== undefined && checker.all.length > 0) {
    return checker.all.every((child) => isLearningChecker(child));
  }
  const kind = checker.kind;
  if (kind === undefined) {
    return false;
  }
  return LEARNING_CHECKER_KINDS.has(kind);
}

/** Train, non-public tasks for a personality with learnable checkers only (D8.1). */
export function learningTasks(bank: LoadedBank, personalityId: string): LoadedTask[] {
  const out: LoadedTask[] = [];
  for (const suite of bank.suites) {
    for (const task of suite.tasks) {
      if (task.manifest.personality !== personalityId) {
        continue;
      }
      if (task.split !== 'train') {
        continue;
      }
      if (task.manifest.source.kind === 'public') {
        continue;
      }
      if (!isLearningChecker(task.manifest.checker)) {
        continue;
      }
      out.push(task);
    }
  }
  return out;
}

/**
 * One replay case's worth of a bank task: a single prompt and a single
 * authored assertion. Structurally `EvalCaseTask` (learning-inbox cases.ts),
 * declared here because eval-harness must never import learning-inbox.
 */
export interface LearningCaseTask {
  id: string;
  prompt: string;
  expected: string;
  match: 'exact' | 'contains' | 'regex' | 'llm';
}

function caseAssertion(checker: CheckerSpec): Pick<LearningCaseTask, 'expected' | 'match'> | null {
  if (checker.all !== undefined && checker.all.length > 0) {
    const [only, ...rest] = checker.all;
    return only !== undefined && rest.length === 0 ? caseAssertion(only) : null;
  }
  if (checker.kind === 'rubric') {
    const criteria = checker.run?.trim() ?? '';
    return criteria.length > 0 ? { expected: criteria, match: 'llm' } : null;
  }
  if (checker.kind === 'answer') {
    let json: unknown;
    try {
      json = JSON.parse(checker.run ?? '');
    } catch {
      return null; // `runAnswerChecker` fails this task too; nothing to replay.
    }
    const parsed = AnswerRunSchema.safeParse(json);
    return parsed.success ? { expected: parsed.data.expected, match: parsed.data.match } : null;
  }
  // `tool` (and anything else): one `EvalCaseTask` carries a text assertion only.
  return null;
}

/**
 * A `learningTasks` entry as a replay case task, or null when one prompt and
 * one assertion cannot hold it: a multi-turn input, a `tool` checker, an `all`
 * with more than one child, or a run that does not parse.
 * Pinned by `learning-case-task.test.ts`.
 */
export function learningCaseTask(task: LoadedTask): LearningCaseTask | null {
  if ((task.manifest.input.turns?.length ?? 0) > 0) return null;
  const prompt = task.manifest.input.prompt;
  if (prompt.trim().length === 0) return null;
  const assertion = caseAssertion(task.manifest.checker);
  return assertion === null ? null : { id: task.manifest.id, prompt, ...assertion };
}

export interface TrainingAttemptRow {
  taskId: string;
  split: string;
  source: string;
}

/**
 * Train rows only (D8.3). Held-out rows are dropped, never exported; a public
 * row or a split that is neither `train` nor `heldout` throws (fail closed).
 * Pinned by `public-adapter.test.ts` and wiring's `eval-training-export.test.ts`.
 */
export function trainingRows(rows: TrainingAttemptRow[]): TrainingAttemptRow[] {
  const out: TrainingAttemptRow[] = [];
  for (const row of rows) {
    if (row.source === 'public') {
      throw new Error(`training export refuses public attempt: ${row.taskId}`);
    }
    if (row.split === 'heldout') {
      continue;
    }
    if (row.split !== 'train') {
      throw new Error(`training export refuses unknown split: ${row.taskId} (split=${row.split})`);
    }
    out.push(row);
  }
  return out;
}
