import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import type { DockerSandbox } from '@ethosagent/sandbox-docker';
import type { Storage } from '@ethosagent/types';
import { runChecker } from '../checkers';
import { taskCheckerContext } from '../checkers/task-context';
import type { CheckerContext, CheckerResult, CheckerSpec } from '../checkers/types';
import { copyTree } from '../copy-tree';
import type { LoadedTask } from './loader';
import type { CheckerRunner, CheckerRunResult } from './validate';

/** Checker kinds that grade the workspace. `answer`/`tool`/`rubric` grade the transcript; `external` the public harness. */
const WORKSPACE_KINDS: ReadonlySet<string> = new Set(['command', 'files', 'state']);

/** The bank's unpublished-image marker (`evals/suites/*\/suite.yaml`): digest-shaped, but no registry has it. */
const PLACEHOLDER_DIGEST = /@sha256:f{64}$/;

/** No agent ran, so a rubric judge's "differs from the agent" rule has nothing to compare; rubric leaves are pruned anyway. */
const GATE_AGENT_MODEL = 'validity-gate';

/**
 * The workspace-graded part of a checker tree: `command`/`files`/`state`
 * leaves are kept, transcript-graded leaves dropped. `null` when nothing is
 * left; such a task has no fixture/solution semantics and the gate skips it.
 */
export function workspaceGradedChecker(spec: CheckerSpec): CheckerSpec | null {
  if (spec.all !== undefined && spec.all.length > 0) {
    const kept = spec.all
      .map(workspaceGradedChecker)
      .filter((c): c is CheckerSpec => c !== null);
    return kept.length > 0 ? { ...spec, all: kept } : null;
  }
  return spec.kind !== undefined && WORKSPACE_KINDS.has(spec.kind) ? spec : null;
}

export interface RunnerBackedCheckerRunnerDeps {
  /** Reads the task dirs and holds the temporary workspaces; the same `Storage` the bank was loaded with. */
  storage: Storage;
  sandbox: Pick<DockerSandbox, 'run' | 'isAvailable'>;
  /** Parent of the per-run workspaces. Holds no `~/.ethos` data, so an OS temp dir is fine. */
  tempRoot: string;
  /** Defaults to `runChecker`, the one checker executor `SuiteRunner` also calls. */
  checker?: (spec: CheckerSpec, ctx: CheckerContext) => Promise<CheckerResult>;
  signal?: AbortSignal;
}

/**
 * The D4 gate's `CheckerRunner`, grading the way `SuiteRunner` grades an
 * attempt: the workspace is a copy of `fixture/` (`mode: 'solution'` overlays
 * `solution/`, whose files replace or add at the same relative paths — the
 * bank stores solutions as partial file trees, no patches), the task-root
 * `checker/` is copied beside it, and `runChecker` runs with
 * `taskCheckerContext` (same image, ceilings, ro mounts, `--network none`,
 * digest required — `checkerRunOptions`, checkers/sandbox-run.ts). The
 * per-run directory is removed afterwards, pass or throw.
 */
export function createRunnerBackedCheckerRunner(deps: RunnerBackedCheckerRunnerDeps): CheckerRunner {
  const check = deps.checker ?? runChecker;
  const signal = deps.signal ?? new AbortController().signal;
  return {
    async run(task: LoadedTask, mode: 'fixture' | 'solution'): Promise<CheckerRunResult> {
      const spec = workspaceGradedChecker(task.manifest.checker);
      if (spec === null) {
        return { pass: false, skipped: true, detail: 'checker is not workspace-graded' };
      }
      if (mode === 'solution' && !task.hasSolution) {
        return { pass: false, skipped: true, detail: 'task has no solution/' };
      }
      if (PLACEHOLDER_DIGEST.test(task.manifest.env.image)) {
        return {
          pass: false,
          infra: true,
          detail: `image ${task.manifest.env.image} is the unpublished placeholder digest; publish the eval image and pin its digest`,
        };
      }
      const root = join(deps.tempRoot, randomUUID());
      const workspaceDir = join(root, 'workspace');
      const checkerDir = join(root, 'checker');
      try {
        await copyTree(deps.storage, join(task.dir, 'fixture'), workspaceDir);
        if (mode === 'solution') {
          await copyTree(deps.storage, join(task.dir, 'solution'), workspaceDir);
        }
        await copyTree(deps.storage, join(task.dir, 'checker'), checkerDir);
        const result = await check(
          spec,
          taskCheckerContext(task, {
            workspaceDir,
            checkerDir,
            finalText: '',
            toolCalls: [],
            sandbox: deps.sandbox,
            agentModel: GATE_AGENT_MODEL,
            signal,
          }),
        );
        return { pass: result.pass, infra: result.infra, detail: result.detail };
      } finally {
        if (await deps.storage.exists(root)) {
          await deps.storage.remove(root, { recursive: true });
        }
      }
    },
  };
}
