// The task browser's single source of truth (Lab → Eval → Suites → Tasks): the list of a suite's
// tasks and one task's detail, as the `evalSuite.tasks` and `evalSuite.task` RPCs serve them.
//
// Redaction lives HERE, not in a client. A train task is shown in full (prompt, turns, env, budget,
// grader kind, fixture file names). A held-out task is built from an allow-list of identity fields
// only (id, category, difficulty, split, source kind) plus its recent outcomes, which are scores:
// its prompt, turns, checker, fixture and solution are never read into the result, so they cannot
// be serialised. A checker's `run` string and scripts are never returned for any split. Pinned by
// `__tests__/eval-tasks.test.ts` ('redaction: ...') and the matching RPC test in apps/web-api.
//
// Suites load through the one loader (`resolveSuite`, the roots `listEvalSuites` uses): built-in
// first, then `<dataDir>/evals/suites`. Outcomes are read through `openEvalReader`, which never
// creates `evals.db`; nothing here writes.

import { join } from 'node:path';
import type { EvalTask } from '@ethosagent/eval-harness';
import type { Storage } from '@ethosagent/types';
import { isPublicSuiteId, PUBLIC_SUITES, publicSuiteStatus } from './eval-public-suites';
import {
  builtinSuitesDirOn,
  type ResolvedSuite,
  resolveSuite,
  type SuiteRoots,
  suiteDirs,
} from './eval-run';
import { type EvalSuiteReader, openEvalReader, withEvalReader } from './eval-views';

/** Runs of the suite whose outcomes each task shows. */
export const DEFAULT_OUTCOME_RUNS = 5;
/** Most fixture file names a detail lists. */
const FIXTURE_NAMES_CAP = 200;
const FIXTURE_DEPTH_CAP = 6;

export type TaskOutcomeKind = 'pass' | 'fail' | 'infra_error' | 'budget_stopped';
export interface TaskOutcome {
  runId: string;
  outcome: TaskOutcomeKind;
}

interface TaskIdentity {
  taskId: string;
  suiteId: string;
  category: string;
  difficulty: EvalTask['difficulty'];
  sourceKind: EvalTask['source']['kind'];
  outcomes: TaskOutcome[];
}

export interface TrainTaskRow extends TaskIdentity {
  split: 'train';
  graderKind: string;
}
export interface HeldoutTaskRow extends TaskIdentity {
  split: 'heldout';
}
export type SuiteTaskRow = TrainTaskRow | HeldoutTaskRow;

export interface SuiteTaskList {
  suiteId: string;
  counts: { train: number; heldout: number };
  tasks: SuiteTaskRow[];
}

export interface TrainTaskDetail extends TaskIdentity {
  split: 'train';
  prompt: string;
  turns: string[];
  env: {
    image: string;
    digest: string;
    network: 'none' | 'bridge';
    memoryMb: number;
    cpu: number;
    timeoutSec: number;
  };
  budget: { maxCostUsd: number; maxToolCalls: number };
  grader: { kind: string; timeoutSec: number | null };
  fixtureFiles: string[];
  fixtureTruncated: boolean;
  hasSolution: boolean;
}
export type SuiteTaskDetail = TrainTaskDetail | HeldoutTaskRow;

export interface SuiteTasksEnv extends SuiteRoots {
  /** Override the store reader (tests); defaults to `openEvalReader(dataDir, storage)`. */
  openReader?: () => Promise<EvalSuiteReader | null>;
  /** Runs shown per task; defaults to `DEFAULT_OUTCOME_RUNS`. */
  outcomeRuns?: number;
}

export interface SuiteTaskFilter {
  split?: 'train' | 'heldout';
  category?: string;
  /** Case-insensitive substring of the task id. */
  search?: string;
}

/** The env a host needs: `storage`, the data dir, and the built-in suites dir when it exists. */
export async function suiteTasksEnv(dataDir: string, storage: Storage): Promise<SuiteTasksEnv> {
  const builtin = await builtinSuitesDirOn(storage);
  return { storage, dataDir, ...(builtin !== undefined ? { builtinSuitesDir: builtin } : {}) };
}

/** Every checker kind in a (possibly composite) checker, in first-seen order, joined by " + ". */
function graderKind(checker: EvalTask['checker']): string {
  const kinds: string[] = [];
  const walk = (c: EvalTask['checker']): void => {
    if (c.kind !== undefined && !kinds.includes(c.kind)) kinds.push(c.kind);
    for (const inner of c.all ?? []) walk(inner);
  };
  walk(checker);
  return kinds.join(' + ');
}

/** One run's result for a task: all attempts pass → pass; else fail, budget, infra in that order. */
function runOutcome(outcomes: readonly string[]): TaskOutcomeKind {
  if (outcomes.every((o) => o === 'pass')) return 'pass';
  if (outcomes.some((o) => o === 'fail' || o === 'timeout' || o === 'agent_error')) return 'fail';
  if (outcomes.some((o) => o === 'budget_exceeded')) return 'budget_stopped';
  return 'infra_error';
}

/** `taskId` → its outcomes in the suite's last valid runs, newest first. Empty with no `evals.db`. */
async function readOutcomes(
  env: SuiteTasksEnv,
  suiteId: string,
): Promise<Map<string, TaskOutcome[]>> {
  const limit = env.outcomeRuns ?? DEFAULT_OUTCOME_RUNS;
  return withEvalReader(
    () => env.openReader?.() ?? openEvalReader(env.dataDir, env.storage),
    (reader) => {
      const byTask = new Map<string, TaskOutcome[]>();
      for (const run of reader.recentRuns(suiteId, { status: 'valid', limit })) {
        const perTask = new Map<string, string[]>();
        for (const a of reader.attempts(run.runId)) {
          if (a.suiteId !== suiteId) continue;
          perTask.set(a.taskId, [...(perTask.get(a.taskId) ?? []), a.outcome]);
        }
        for (const [taskId, outs] of perTask) {
          byTask.set(taskId, [
            ...(byTask.get(taskId) ?? []),
            { runId: run.runId, outcome: runOutcome(outs) },
          ]);
        }
      }
      return byTask;
    },
    () => new Map<string, TaskOutcome[]>(),
  );
}

function identityOf(
  suiteId: string,
  task: ResolvedSuite['tasks'][number],
  outcomes: Map<string, TaskOutcome[]>,
): TaskIdentity {
  const m = task.manifest;
  return {
    taskId: m.id,
    suiteId,
    category: m.category,
    difficulty: m.difficulty,
    sourceKind: m.source.kind,
    outcomes: outcomes.get(m.id) ?? [],
  };
}

/** The held-out shape: identity and outcomes, built field by field. Never spread a manifest here. */
function heldoutRow(id: TaskIdentity): HeldoutTaskRow {
  return { ...id, split: 'heldout' };
}

/**
 * The suite's tasks, redacted, or null when no such suite exists. `counts` ignore the filter.
 * Throws the loader's INVALID_INPUT error when the suite exists but does not load.
 */
export async function listSuiteTasks(
  env: SuiteTasksEnv,
  suiteId: string,
  filter: SuiteTaskFilter = {},
): Promise<SuiteTaskList | null> {
  // `suiteId` comes from RPC input and is joined into a path by the loader, so only a name found
  // by listing the suite roots is used; "../x" or "a/../b" is never in that list. Pinned by
  // 'an id that is not a listed suite dir is unknown' (eval-tasks.test.ts).
  if (!(await suiteIdsOn(env)).includes(suiteId)) return null;
  const suite = await resolveSuite(env, suiteId, 'all');
  const outcomes = await readOutcomes(env, suiteId);
  const needle = filter.search?.toLowerCase();
  const counts = {
    train: suite.tasks.filter((t) => t.split === 'train').length,
    heldout: suite.tasks.filter((t) => t.split === 'heldout').length,
  };
  const tasks: SuiteTaskRow[] = [];
  for (const t of suite.tasks) {
    if (filter.split !== undefined && t.split !== filter.split) continue;
    if (filter.category !== undefined && t.manifest.category !== filter.category) continue;
    if (needle !== undefined && !t.manifest.id.toLowerCase().includes(needle)) continue;
    const id = identityOf(suiteId, t, outcomes);
    tasks.push(
      t.split === 'heldout'
        ? heldoutRow(id)
        : { ...id, split: 'train', graderKind: graderKind(t.manifest.checker) },
    );
  }
  return { suiteId, counts, tasks };
}

/**
 * Relative file names under `dir`, sorted, capped; names only, no content is read. `Storage` has
 * no lstat, so a symlink cannot be told from a file; but `listEntries` reports a symlink as a
 * non-directory (a dirent is never `isDirectory()` for a link), so the walk never follows a link
 * into another tree. Pinned by 'a symlinked fixture dir is not walked' (eval-tasks.test.ts).
 */
async function fixtureNames(
  storage: Storage,
  dir: string,
): Promise<{ files: string[]; truncated: boolean }> {
  const files: string[] = [];
  let truncated = false;
  const walk = async (abs: string, rel: string, depth: number): Promise<void> => {
    if (!(await storage.exists(abs))) return;
    const entries = [...(await storage.listEntries(abs))].sort((a, b) =>
      a.name < b.name ? -1 : 1,
    );
    for (const e of entries) {
      if (files.length >= FIXTURE_NAMES_CAP) {
        truncated = true;
        return;
      }
      const name = rel === '' ? e.name : `${rel}/${e.name}`;
      if (!e.isDir) files.push(name);
      else if (depth < FIXTURE_DEPTH_CAP) await walk(join(abs, e.name), name, depth + 1);
    }
  };
  await walk(dir, '', 0);
  return { files, truncated };
}

/**
 * Suite ids on disk (built-in and user roots) plus imported public suites, sorted. The only ids a
 * caller may name. A directory with a public id is skipped (reserved, `suiteRootOf`).
 */
async function suiteIdsOn(env: SuiteTasksEnv): Promise<string[]> {
  const ids = new Set<string>();
  for (const root of [env.builtinSuitesDir, join(env.dataDir, 'evals', 'suites')]) {
    for (const id of await suiteDirs(env.storage, root)) {
      if (!isPublicSuiteId(id)) ids.add(id);
    }
  }
  for (const id of Object.keys(PUBLIC_SUITES)) {
    if ((await publicSuiteStatus(env, id)).imported) ids.add(id);
  }
  return [...ids].sort();
}

/** The task's own personality first (a suite id usually equals it), then the rest. */
function personalityFirst(ids: readonly string[], taskId: string): string[] {
  const first = taskId.split('/')[0] ?? '';
  return [...ids].sort((a, b) => Number(b === first) - Number(a === first) || (a < b ? -1 : 1));
}

/**
 * One task: full for train, the held-out stub for held-out, null when no suite has it. A suite
 * that does not load is skipped, so one broken user suite does not hide the others.
 */
export async function suiteTaskDetail(
  env: SuiteTasksEnv,
  taskId: string,
): Promise<SuiteTaskDetail | null> {
  // `taskId` is only compared with loaded manifests' ids, never joined into a path.
  for (const suiteId of personalityFirst(await suiteIdsOn(env), taskId)) {
    let suite: ResolvedSuite;
    try {
      suite = await resolveSuite(env, suiteId, 'all');
    } catch {
      continue;
    }
    const task = suite.tasks.find((t) => t.manifest.id === taskId);
    if (task === undefined) continue;
    const id = identityOf(suiteId, task, await readOutcomes(env, suiteId));
    if (task.split === 'heldout') return heldoutRow(id);
    const m = task.manifest;
    const at = m.env.image.indexOf('@');
    const fixture = await fixtureNames(env.storage, join(task.dir, 'fixture'));
    return {
      ...id,
      split: 'train',
      prompt: m.input.prompt,
      turns: m.input.turns ?? [],
      env: {
        image: at < 0 ? m.env.image : m.env.image.slice(0, at),
        digest: at < 0 ? '' : m.env.image.slice(at + 1, at + 1 + 'sha256:'.length + 12),
        network: m.env.network,
        memoryMb: m.env.memoryMb,
        cpu: m.env.cpu,
        timeoutSec: m.env.timeoutSec,
      },
      budget: { maxCostUsd: m.budget.maxCostUsd, maxToolCalls: m.budget.maxToolCalls },
      grader: { kind: graderKind(m.checker), timeoutSec: m.checker.timeoutSec ?? null },
      fixtureFiles: fixture.files,
      fixtureTruncated: fixture.truncated,
      hasSolution: task.hasSolution,
    };
  }
  return null;
}
