import type { Storage } from '@ethosagent/types';
import { checkerRefs } from '../checkers/sandbox-run';
import type { LoadedBank, LoadedTask } from './loader';
import type { EvalTask } from './schema';

export const EVAL_CANARY_LINE = '# ethos-eval-canary: 8c1f4e2a9b07d6c3';

const DEFAULT_EXECUTABLE_FLOOR = 0.8;

type CheckerShape = EvalTask['checker'];

export interface CheckerRunner {
  run(task: LoadedTask, mode: 'fixture' | 'solution'): Promise<{ pass: boolean }>;
}

function checkerNodeRubricOnly(node: CheckerShape): boolean {
  if (node.kind !== undefined && node.kind !== 'rubric') {
    return false;
  }
  if (node.all !== undefined && node.all.length > 0) {
    if (node.all.some((child) => !checkerNodeRubricOnly(child))) {
      return false;
    }
    return true;
  }
  return node.kind === 'rubric';
}

function taskHasExecutableChecker(checker: CheckerShape): boolean {
  return !checkerNodeRubricOnly(checker);
}

function lintSuiteExecutableFloorReason(suite: LoadedBank['suites'][0], errors: string[]): boolean {
  const floor = suite.manifest.executableFloor;
  if (floor === undefined || floor >= DEFAULT_EXECUTABLE_FLOOR) {
    return true;
  }
  const reason = suite.manifest.executableFloorReason?.trim() ?? '';
  if (reason.length === 0) {
    errors.push(
      `suite ${suite.manifest.id}: executableFloor below 0.8 requires executableFloorReason in suite.yaml`,
    );
    return false;
  }
  return true;
}

function suiteExecutableFloor(manifest: LoadedBank['suites'][0]['manifest']): number {
  const floor = manifest.executableFloor;
  if (floor === undefined) return DEFAULT_EXECUTABLE_FLOOR;
  if (floor < DEFAULT_EXECUTABLE_FLOOR) {
    const reason = manifest.executableFloorReason?.trim() ?? '';
    if (reason.length === 0) return DEFAULT_EXECUTABLE_FLOOR;
    return floor;
  }
  return floor;
}

function lintExecutableShare(
  suite: LoadedBank['suites'][0],
  builtin: boolean,
  errors: string[],
): void {
  if (!builtin || suite.tasks.length === 0) return;
  const floor = suiteExecutableFloor(suite.manifest);
  const executable = suite.tasks.filter((t) => taskHasExecutableChecker(t.manifest.checker)).length;
  const share = executable / suite.tasks.length;
  if (share < floor) {
    const pct = Math.round(floor * 100);
    errors.push(
      `suite ${suite.manifest.id}: only ${executable}/${suite.tasks.length} tasks have a non-rubric checker (${Math.round(share * 100)}%); need at least ${pct}%`,
    );
  }
}

function lintRubricReason(task: LoadedTask, errors: string[]): void {
  if (
    checkerNodeRubricOnly(task.manifest.checker) &&
    (task.manifest.rubricReason === undefined || task.manifest.rubricReason.length === 0)
  ) {
    errors.push(`task ${task.manifest.id}: rubric-only checker requires rubricReason`);
  }
}

function lintAuthoredSolution(task: LoadedTask, errors: string[]): void {
  if (task.manifest.source.kind === 'authored' && !task.hasSolution) {
    errors.push(`task ${task.manifest.id}: source.kind authored requires a solution/ directory`);
  }
}

function lintCanary(task: LoadedTask, errors: string[]): void {
  if (!task.taskYaml.includes(EVAL_CANARY_LINE)) {
    errors.push(`task ${task.manifest.id}: missing canary line ${EVAL_CANARY_LINE}`);
  }
}

function lintTodoChecker(task: LoadedTask, errors: string[]): void {
  if (task.taskYaml.includes('TODO-checker')) {
    errors.push(
      `task ${task.manifest.id}: checker run still contains TODO-checker; replace before promotion`,
    );
  }
}

function commandRuns(node: CheckerShape): string[] {
  const own = node.kind === 'command' && node.run !== undefined ? [node.run] : [];
  return [...own, ...(node.all ?? []).flatMap(commandRuns)];
}

function joinTaskPath(...parts: string[]): string {
  return parts.filter((p) => p.length > 0).join('/');
}

/**
 * Plan D6: the grader lives in the task-root `checker/`, mounted at /checker
 * only after the agent is done. A run line naming a file that is not there
 * would grade against nothing (or against an agent-written file), and a
 * `fixture/checker/` is copied into the workspace where the agent can read and
 * rewrite it.
 */
async function lintCheckerLayout(
  task: LoadedTask,
  storage: Storage,
  errors: string[],
): Promise<void> {
  const runs = commandRuns(task.manifest.checker);
  if (runs.length === 0) return;
  const id = task.manifest.id;
  if (await storage.exists(joinTaskPath(task.dir, 'fixture', 'checker'))) {
    errors.push(
      `task ${id}: fixture/checker/ is visible to and editable by the agent; move the grader to the task-root checker/`,
    );
  }
  const seen = new Set<string>();
  for (const run of runs) {
    // `checkerRefs` (checkers/sandbox-run.ts) shares its token rule with the
    // runner's `containerCommandLine`, so lint and rewrite cannot diverge.
    for (const rel of checkerRefs(run)) {
      if (rel.length === 0 || seen.has(rel)) continue;
      seen.add(rel);
      if (rel.split('/').includes('..')) {
        errors.push(`task ${id}: checker reference checker/${rel} escapes checker/`);
        continue;
      }
      if (!(await storage.exists(joinTaskPath(task.dir, 'checker', rel)))) {
        errors.push(
          `task ${id}: command checker references checker/${rel}, which is missing from the task-root checker/`,
        );
      }
    }
  }
}

async function gateCheckerDocker(
  tasks: LoadedTask[],
  checker: CheckerRunner,
  errors: string[],
): Promise<void> {
  for (const task of tasks) {
    const fixture = await checker.run(task, 'fixture');
    if (fixture.pass) {
      errors.push(`task ${task.manifest.id}: checker trivially passable on untouched fixture`);
    }
    const solution = await checker.run(task, 'solution');
    if (!solution.pass) {
      errors.push(`task ${task.manifest.id}: broken checker — solution pass expected`);
    }
  }
}

export async function validateSuite(
  bank: LoadedBank,
  opts: {
    builtin: boolean;
    checker?: CheckerRunner;
    docker?: boolean;
    /** Reads task dirs for the checker-layout lint; without it that lint is skipped. */
    storage?: Storage;
  },
): Promise<{ ok: boolean; errors: string[] }> {
  const errors: string[] = [];

  for (const err of bank.errors) {
    errors.push(`${err.file} (${err.path}): ${err.message}`);
  }

  if (opts.docker && opts.checker === undefined) {
    errors.push('checker runner is not wired');
  }

  for (const suite of bank.suites) {
    lintSuiteExecutableFloorReason(suite, errors);
    lintExecutableShare(suite, opts.builtin, errors);
    for (const task of suite.tasks) {
      lintRubricReason(task, errors);
      lintAuthoredSolution(task, errors);
      lintTodoChecker(task, errors);
      if (opts.storage !== undefined) {
        await lintCheckerLayout(task, opts.storage, errors);
      }
      if (opts.builtin) {
        lintCanary(task, errors);
      }
    }
    if (opts.docker && opts.checker) {
      await gateCheckerDocker(suite.tasks, opts.checker, errors);
    }
  }

  return { ok: errors.length === 0, errors };
}
