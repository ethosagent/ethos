import type { Storage } from '@ethosagent/types';
import { type DesktopTask, groupOf, parseDesktopTask } from './task';
import type { DesktopTaskResult } from './types';

// Loading and scheduling the desktop eval suite (plan 08 Task 8.3). Pinned by
// src/desktop/__tests__/suite.test.ts; the committed suite is loaded by
// apps/ethos/src/commands/__tests__/eval-desktop-suite.test.ts.

export interface TaskLoadError {
  file: string;
  error: string;
}

/** Every `<id>.json` under `dir`, in name order. A bad file is reported, never skipped silently. */
export async function loadDesktopTasks(
  storage: Storage,
  dir: string,
): Promise<{ tasks: DesktopTask[]; errors: TaskLoadError[] }> {
  const files = (await storage.list(dir)).filter((f) => f.endsWith('.json')).sort();
  const tasks: DesktopTask[] = [];
  const errors: TaskLoadError[] = [];
  for (const file of files) {
    const text = await storage.read(`${dir.replace(/\/$/, '')}/${file}`);
    let raw: unknown;
    try {
      raw = JSON.parse(text ?? '');
    } catch (e) {
      errors.push({ file, error: `not valid JSON: ${e instanceof Error ? e.message : String(e)}` });
      continue;
    }
    const parsed = parseDesktopTask(raw);
    if (!parsed.ok) {
      errors.push({ file, error: parsed.error });
      continue;
    }
    if (`${parsed.task.id}.json` !== file) {
      errors.push({
        file,
        error: `task id '${parsed.task.id}' must match the file name (this also keeps ids unique)`,
      });
      continue;
    }
    tasks.push(parsed.task);
  }
  return { tasks, errors };
}

export interface SuiteOptions {
  concurrency: number;
  onProgress?: (done: number, total: number) => void;
}

/** Runs the tasks with at most `concurrency` at once; results keep task order. */
export async function runDesktopSuite(
  runner: { runTask(task: DesktopTask): Promise<DesktopTaskResult> },
  tasks: readonly DesktopTask[],
  opts: SuiteOptions,
): Promise<DesktopTaskResult[]> {
  const results: DesktopTaskResult[] = new Array(tasks.length);
  let next = 0;
  let done = 0;
  const worker = async (): Promise<void> => {
    for (;;) {
      const i = next++;
      const task = tasks[i];
      if (!task) return;
      try {
        results[i] = await runner.runTask(task);
      } catch (e) {
        results[i] = {
          metrics: {
            id: task.id,
            group: groupOf(task),
            success: false,
            steps: 0,
            tokensIn: 0,
            tokensOut: 0,
            costUsd: 0,
            approvalsAsked: 0,
            takeovers: 0,
            guarded: false,
            wallS: 0,
          },
          verifiers: [],
          error: e instanceof Error ? e.message : String(e),
          reply: '',
        };
      }
      done += 1;
      opts.onProgress?.(done, tasks.length);
    }
  };
  await Promise.all(
    Array.from({ length: Math.max(1, Math.min(opts.concurrency, tasks.length)) }, worker),
  );
  return results;
}
