import type { CheckerSpec } from './checkers';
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

export interface TrainingAttemptRow {
  taskId: string;
  split: string;
  source: string;
}

/** Refuse held-out or public rows before training export (D8.1). */
export function trainingRows(rows: TrainingAttemptRow[]): TrainingAttemptRow[] {
  const out: TrainingAttemptRow[] = [];
  for (const row of rows) {
    if (row.source === 'public') {
      throw new Error(`training export refuses public attempt: ${row.taskId}`);
    }
    if (row.split !== 'train') {
      throw new Error(
        `training export refuses held-out attempt: ${row.taskId} (split=${row.split})`,
      );
    }
    out.push(row);
  }
  return out;
}
