// `ethos eval desktop [--tasks <dir>] [--concurrency N] [--json] [--only a,b] [--image <ref>] [--personality <id>]`
// (plan 08 Tasks 8.3 and 8.5). The command core: load and validate the task files, run them through a
// rig with bounded concurrency, write one metrics row per task, print the report. The rig (a real agent
// loop and desktop manager) is injected, so the unit test drives this with a fake and no Docker:
// src/commands/__tests__/eval-desktop.test.ts. The real rig is ./eval-desktop-rig.ts.

import { EthosError, type Storage } from '@ethosagent/types';
import {
  buildReport,
  type DesktopEvalRunner,
  type DesktopTask,
  type DesktopTaskResult,
  formatReport,
  loadDesktopTasks,
  metricsJsonl,
  runDesktopSuite,
} from '@ethosagent/wiring';

export const DESKTOP_EVAL_USAGE =
  'Usage: ethos eval desktop [--tasks evals/desktop/tasks] [--concurrency 2] [--only <id,id>] [--image <ref>] [--personality <id>] [--json]';

export interface DesktopEvalOptions {
  tasksDir: string;
  concurrency: number;
  json: boolean;
  only: string[] | undefined;
  /** Digest-pinned eval image (`ethos desktop build-image --variant eval`); defaults to `desktop.image`. */
  image: string | undefined;
  /** A personality whose toolset.yaml lists the desktop_* tools; defaults to the configured one. */
  personality: string | undefined;
}

const invalid = (cause: string, action = DESKTOP_EVAL_USAGE): EthosError =>
  new EthosError({ code: 'INVALID_INPUT', cause, action });

export function parseDesktopEvalArgs(args: readonly string[]): DesktopEvalOptions {
  const o: DesktopEvalOptions = {
    tasksDir: 'evals/desktop/tasks',
    concurrency: 2,
    json: false,
    only: undefined,
    image: undefined,
    personality: undefined,
  };
  for (let i = 0; i < args.length; i++) {
    const a = args[i] ?? '';
    const value = (): string => {
      const v = args[++i];
      if (v === undefined || v.startsWith('--')) throw invalid(`${a} needs a value`);
      return v;
    };
    if (a === '--json') o.json = true;
    else if (a === '--tasks') o.tasksDir = value();
    else if (a === '--image') o.image = value();
    else if (a === '--personality') o.personality = value();
    else if (a === '--only') o.only = value().split(',').filter(Boolean);
    else if (a === '--concurrency' || a === '-c') {
      const n = Number(value());
      if (!Number.isInteger(n) || n < 1) throw invalid('--concurrency must be a positive integer');
      o.concurrency = n;
    }
  }
  return o;
}

export interface DesktopEvalRig {
  runner: Pick<DesktopEvalRunner, 'runTask'>;
  /** Stops containers and releases the loop and stores. Called once, even when a task threw. */
  close(): Promise<void>;
}

export interface DesktopEvalCommandDeps {
  options: DesktopEvalOptions;
  storage: Storage;
  /** Where the one-row-per-task metrics JSONL goes. */
  outputPath: string;
  /** Builds the rig; called only after every task file validated. `evalsRoot` is the directory `fixtures/` hangs under. */
  makeRig(
    options: DesktopEvalOptions,
    readFixture: (src: string) => Promise<Uint8Array>,
  ): Promise<DesktopEvalRig>;
  out: { say(line: string): void; json(doc: unknown): void };
}

const dirname = (p: string): string => {
  const i = p.replace(/\/+$/, '').lastIndexOf('/');
  return i <= 0 ? (i === 0 ? '/' : '.') : p.slice(0, i);
};

export async function runDesktopEvalCommand(
  deps: DesktopEvalCommandDeps,
): Promise<{ exitCode: number; results: DesktopTaskResult[] }> {
  const { options, storage, out } = deps;
  const loaded = await loadDesktopTasks(storage, options.tasksDir);
  if (loaded.errors.length > 0) {
    throw new EthosError({
      code: 'INVALID_INPUT',
      cause: `Invalid desktop eval task files: ${loaded.errors.map((e) => `${e.file}: ${e.error}`).join(' | ')}`,
      action:
        'Fix the named task files; each must match extensions/eval-harness/src/desktop/task.ts.',
    });
  }
  let tasks: DesktopTask[] = loaded.tasks;
  if (options.only) {
    const known = new Set(tasks.map((t) => t.id));
    const missing = options.only.filter((id) => !known.has(id));
    if (missing.length > 0) {
      throw invalid(
        `unknown task id(s): ${missing.join(', ')}`,
        `Task ids are the file names in ${options.tasksDir}.`,
      );
    }
    const want = new Set(options.only);
    tasks = tasks.filter((t) => want.has(t.id));
  }
  if (tasks.length === 0) {
    throw invalid(
      `no tasks found in ${options.tasksDir}`,
      'Point --tasks at a directory of <id>.json task files.',
    );
  }

  const evalsRoot = dirname(options.tasksDir);
  const readFixture = async (src: string): Promise<Uint8Array> => {
    const bytes = await storage.readBytes(`${evalsRoot}/${src}`);
    if (!bytes) {
      throw new EthosError({
        code: 'FILE_NOT_FOUND',
        cause: `no such fixture ${evalsRoot}/${src}`,
        action: "Fix the task's put_file src, or restore the fixture file.",
      });
    }
    return bytes;
  };

  out.say(`ethos eval desktop  ${tasks.length} tasks · concurrency ${options.concurrency}`);
  const rig = await deps.makeRig(options, readFixture);
  let results: DesktopTaskResult[];
  try {
    results = await runDesktopSuite(rig.runner, tasks, {
      concurrency: options.concurrency,
      onProgress: (done, total) => out.say(`  ${done}/${total}`),
    });
  } finally {
    await rig.close();
  }

  await storage.write(deps.outputPath, metricsJsonl(results));
  const report = buildReport(results);
  const failed = report.total - report.passed;
  if (options.json) {
    out.json({
      ok: true,
      mode: 'desktop',
      tasks: report.total,
      ...report,
      failed,
      output: deps.outputPath,
    });
  } else {
    out.say(`\n${formatReport(report)}\n\nmetrics → ${deps.outputPath}`);
  }
  return { exitCode: failed > 0 ? 1 : 0, results };
}
