import type { EvalSuiteTasks, EvalTaskOutcome } from '@ethosagent/web-contracts';

// Pure helpers for the Suites tab's Tasks table: the filters and the outcome glyphs. The rows come
// from `evalSuite.tasks`, already redacted by the server; nothing here decides what is hidden.

export type TaskRow = EvalSuiteTasks['tasks'][number];

export interface TaskFilters {
  split: 'all' | 'train' | 'heldout';
  category: string | null;
  difficulty: string | null;
  grader: string | null;
  /** Substring of the task id, case-insensitive. */
  search: string;
}

export const NO_FILTERS: TaskFilters = {
  split: 'all',
  category: null,
  difficulty: null,
  grader: null,
  search: '',
};

/** A held-out row has no grader kind, so a grader filter leaves only train rows. */
export function filterTasks(rows: readonly TaskRow[], f: TaskFilters): TaskRow[] {
  const needle = f.search.trim().toLowerCase();
  return rows.filter((r) => {
    if (f.split !== 'all' && r.split !== f.split) return false;
    if (f.category !== null && r.category !== f.category) return false;
    if (f.difficulty !== null && r.difficulty !== f.difficulty) return false;
    if (f.grader !== null && (r.split !== 'train' || r.graderKind !== f.grader)) return false;
    if (needle !== '' && !r.taskId.toLowerCase().includes(needle)) return false;
    return true;
  });
}

/** Distinct values of a field, sorted, for a filter's options. */
export function distinct(values: readonly string[]): string[] {
  return [...new Set(values)].sort((a, b) => a.localeCompare(b));
}

/** "152 train · 58 held-out", as `ethos eval suite list` prints the counts. */
export function countsText(c: { train: number; heldout: number }): string {
  return `${c.train} train · ${c.heldout} held-out`;
}

/** A glyph and a word per outcome: never colour alone (DESIGN.md, semantic colours). */
export const OUTCOME_VIEW: Record<
  EvalTaskOutcome['outcome'],
  { glyph: string; word: string; tone: 'success' | 'error' | 'warning' }
> = {
  pass: { glyph: '✓', word: 'pass', tone: 'success' },
  fail: { glyph: '✗', word: 'fail', tone: 'error' },
  infra_error: { glyph: '!', word: 'infra error', tone: 'warning' },
  budget_stopped: { glyph: '■', word: 'budget stopped', tone: 'warning' },
};

/** The one-line account of how an attempt runs, shown in a train task's drawer.
 *  Enforced by: `prepareEvalHome` (packages/wiring/src/eval-suite.ts: fresh home, fixture copied
 *  into the workspace) and `checkerRunOptions` (extensions/eval-harness/src/checkers/sandbox-run.ts:
 *  workspace mounted `ro`, `networkMode: 'none'`). */
export const HOW_AN_ATTEMPT_RUNS =
  'Each attempt starts in a fresh home with the fixture copied into the workspace. The agent runs in its container under the limits above. The grader then runs in a separate read-only container with no network.';

export const HIDDEN_TASK_NOTICE =
  "Hidden task: its content is not shown, so it can't leak into learning.";
