import { runPool } from '@ethosagent/batch-runner';
import type { Storage } from '@ethosagent/types';
import { checkerRefs } from '../checkers/sandbox-run';
import { INFRA_INVALID_RATE } from '../score';
import type { LoadedBank, LoadedTask } from './loader';
import type { EvalTask } from './schema';

export const EVAL_CANARY_LINE = '# ethos-eval-canary: 8c1f4e2a9b07d6c3';

const DEFAULT_EXECUTABLE_FLOOR = 0.8;

type CheckerShape = EvalTask['checker'];

/** Docker gate tasks graded at once when the caller names no `concurrency`. */
export const DEFAULT_GATE_CONCURRENCY = 4;

export interface CheckerRunResult {
  pass: boolean;
  /** The host failed (daemon down, image pull, placeholder digest): no verdict on the task. */
  infra?: boolean;
  /** The mode has nothing to grade (a transcript-graded checker, no `solution/`). */
  skipped?: boolean;
  detail?: string;
}

export interface CheckerRunner {
  run(task: LoadedTask, mode: 'fixture' | 'solution'): Promise<CheckerRunResult>;
}

export type GateVerdict = 'pass' | 'fail' | 'infra' | 'skipped';

/** One task's D4 gate outcome; `ok` is false when it added an error line. */
export interface TaskGateResult {
  taskId: string;
  fixture: GateVerdict;
  solution: GateVerdict;
  ok: boolean;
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

export interface GateInfraSummary {
  /** Tasks the gate graded in at least one mode (not skipped in both). */
  graded: number;
  /** Graded tasks with an infra result in either mode. */
  infra: number;
  /** D20: `infra / graded > INFRA_INVALID_RATE` (score.ts) — the host, not the bank, failed. */
  invalid: boolean;
}

/** Classifies gate results by verdict; `ethos eval validate --docker` exits 2 when `invalid`. */
export function gateInfraSummary(gate: readonly TaskGateResult[]): GateInfraSummary {
  const graded = gate.filter((g) => g.fixture !== 'skipped' || g.solution !== 'skipped');
  const infra = graded.filter((g) => g.fixture === 'infra' || g.solution === 'infra').length;
  return {
    graded: graded.length,
    infra,
    invalid: graded.length > 0 && infra / graded.length > INFRA_INVALID_RATE,
  };
}

function verdictOf(result: CheckerRunResult): GateVerdict {
  if (result.skipped) return 'skipped';
  if (result.infra) return 'infra';
  return result.pass ? 'pass' : 'fail';
}

async function gateRun(
  checker: CheckerRunner,
  task: LoadedTask,
  mode: 'fixture' | 'solution',
): Promise<CheckerRunResult> {
  try {
    return await checker.run(task, mode);
  } catch (err) {
    // A copy or sandbox throw is the host's failure, not the bank's.
    return { pass: false, infra: true, detail: err instanceof Error ? err.message : String(err) };
  }
}

/**
 * D4 (a)+(b) per task. An infra result gets its own `infra` line and is never
 * read as "trivially passable" or "broken checker", so a broken host is not
 * mistaken for a broken bank. Tasks run `concurrency` at a time; results and
 * error lines come back in task-id order regardless of finish order.
 */
async function gateCheckerDocker(
  tasks: LoadedTask[],
  checker: CheckerRunner,
  concurrency: number,
): Promise<Array<{ gate: TaskGateResult; errors: string[] }>> {
  const slots = new Map<LoadedTask, { gate: TaskGateResult; errors: string[] }>();
  await runPool(
    tasks,
    async (task) => {
      const id = task.manifest.id;
      const fixture = await gateRun(checker, task, 'fixture');
      const solution = await gateRun(checker, task, 'solution');
      const errors: string[] = [];
      const infra = [
        ...(fixture.infra ? [`fixture: ${fixture.detail ?? 'checker sandbox unavailable'}`] : []),
        ...(solution.infra
          ? [`solution: ${solution.detail ?? 'checker sandbox unavailable'}`]
          : []),
      ];
      if (infra.length > 0) {
        errors.push(`task ${id}: infra — ${infra.join('; ')}`);
      }
      if (!fixture.skipped && !fixture.infra && fixture.pass) {
        errors.push(`task ${id}: checker trivially passable on untouched fixture`);
      }
      if (!solution.skipped && !solution.infra && !solution.pass) {
        errors.push(`task ${id}: broken checker — solution pass expected`);
      }
      slots.set(task, {
        gate: {
          taskId: id,
          fixture: verdictOf(fixture),
          solution: verdictOf(solution),
          ok: errors.length === 0,
        },
        errors,
      });
    },
    { concurrency: Math.max(1, concurrency) },
  );
  return [...slots.values()].sort((a, b) => a.gate.taskId.localeCompare(b.gate.taskId));
}

export async function validateSuite(
  bank: LoadedBank,
  opts: {
    builtin: boolean;
    checker?: CheckerRunner;
    docker?: boolean;
    /** Reads task dirs for the checker-layout lint; without it that lint is skipped. */
    storage?: Storage;
    /** Docker gate tasks in flight at once; default `DEFAULT_GATE_CONCURRENCY`. */
    concurrency?: number;
  },
): Promise<{ ok: boolean; errors: string[]; gate?: TaskGateResult[] }> {
  const errors: string[] = [];
  const gate: TaskGateResult[] = [];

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
      const results = await gateCheckerDocker(
        suite.tasks,
        opts.checker,
        opts.concurrency ?? DEFAULT_GATE_CONCURRENCY,
      );
      for (const r of results) {
        gate.push(r.gate);
        errors.push(...r.errors);
      }
    }
  }

  return {
    ok: errors.length === 0,
    errors,
    ...(opts.docker && opts.checker ? { gate } : {}),
  };
}
