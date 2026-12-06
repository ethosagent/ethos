// SWE-bench batch grading (plan 02b D7-D10): the `BatchGrader` `SuiteRunner`
// calls after the pool (once per grade round: the first batch, then each re-grade). It collects each attempt's patch in its instance
// image (`collectSwebenchPatch`, D8) and grades the batch with the pinned
// harness image. The harness drives Docker itself, so its container gets the
// Docker socket: that mount is built here and nowhere else in the eval paths
// (pinned by `__tests__/eval-public-grader.test.ts`, 'no other eval sandbox
// call path mounts the Docker socket'); the opt-in that allows it is
// `publicSuitePreflight` (eval-public-suites.ts).

import { join } from 'node:path';
import {
  type BatchGrader,
  type CheckerResult,
  collectSwebenchPatch,
  gradeSwebenchWithExec,
  type PendingGrade,
  SWEBENCH_VERIFIED,
} from '@ethosagent/eval-harness';
import type { DockerSandbox } from '@ethosagent/sandbox-docker';
import type { Storage } from '@ethosagent/types';
import { assertHarnessImagePublished, SWEBENCH_HARNESS_IMAGE } from './eval-public-import';

/** The host Docker socket the harness container drives (plan 02b O8a: this path only). */
export const DOCKER_SOCKET = '/var/run/docker.sock';

const HARNESS_MEMORY_MB = 4096;
const MIN_HARNESS_MS = 30 * 60_000;
const PER_WAVE_MS = 15 * 60_000;

/** D9: `max(30 min, ceil(n / workers) × 15 min)` for `n` instances on `workers` harness workers. */
export function harnessTimeoutMs(n: number, workers: number): number {
  return Math.max(MIN_HARNESS_MS, Math.ceil(n / Math.max(1, workers)) * PER_WAVE_MS);
}

export interface SwebenchBatchGraderInput {
  sandbox: Pick<DockerSandbox, 'run'>;
  /** Typed `docker ps`/`docker rm -f` for the harness's sibling containers (no generic cli). */
  containers: Pick<DockerSandbox, 'listContainerNames' | 'removeContainer'>;
  storage: Storage;
  /** `<dataDir>/evals/homes/<runId>`; grading uses `<runDir>/grading`. */
  runDir: string;
  runId: string;
  /** The agent model, the predictions' `model_name_or_path`. */
  model: string;
  /** `evalSuite.public.swebenchVerified.graderWorkers`, the harness's `--max_workers`. */
  graderWorkers: number;
  /** The import cache's `harness-dataset.json` (`importPublicSuite`). */
  harnessDatasetPath: string;
  /** Default: `SWEBENCH_HARNESS_IMAGE`. */
  harnessImage?: string;
  /** Called with the batch size when a `grade` call starts, so a host can show "grading N attempts". */
  onGrading?: (attempts: number) => void;
  onError?: (e: unknown) => void;
}

/**
 * Harness v5.0.1 names each instance container `sweb.eval.<instance_id>.<run_id>`
 * (adapters/README.md; not verified against a live run). They are started through the
 * socket, so a harness timeout or abort that kills only the harness leaves them running with
 * the held-out test patch applied.
 */
function isSiblingOf(name: string, harnessRunId: string): boolean {
  return name.startsWith('sweb.eval.') && name.endsWith(`.${harnessRunId}`);
}

function instanceIdOf(item: PendingGrade): string {
  return item.task.manifest.id.slice(SWEBENCH_VERIFIED.taskIdPrefix.length);
}

/**
 * Split into harness runs with each instance at most once: a predictions file
 * holds one patch per `instance_id`, so attempt k of every instance goes in run k.
 */
function waves(items: readonly PendingGrade[]): PendingGrade[][] {
  const seen = new Map<string, number>();
  const out: PendingGrade[][] = [];
  for (const item of items) {
    const k = seen.get(instanceIdOf(item)) ?? 0;
    seen.set(instanceIdOf(item), k + 1);
    const wave = out[k] ?? [];
    wave.push(item);
    out[k] = wave;
  }
  return out;
}

function infra(detail: string): CheckerResult {
  return { pass: false, score: 0, detail, graderCostUsd: 0, infra: true };
}

export function swebenchBatchGrader(input: SwebenchBatchGraderInput): BatchGrader {
  const image = input.harnessImage ?? SWEBENCH_HARNESS_IMAGE;
  const gradingDir = join(input.runDir, 'grading');
  const datasetName = join(gradingDir, 'harness-dataset.json');
  const modelFile = input.model.replace(/\//g, '__');

  const gradeWave = async (
    wave: PendingGrade[],
    harnessRunId: string,
    signal: AbortSignal,
  ): Promise<Map<string, CheckerResult>> => {
    const resultsPath = join(gradingDir, `${modelFile}.${harnessRunId}.json`);
    const byInstance = await gradeSwebenchWithExec({
      exec: (args) =>
        input.sandbox.run(image, args, {
          requireDigest: true,
          networkMode: 'bridge',
          memoryMb: HARNESS_MEMORY_MB,
          timeoutMs: harnessTimeoutMs(wave.length, input.graderWorkers),
          signal,
          mounts: [
            { hostPath: DOCKER_SOCKET, containerPath: DOCKER_SOCKET, mode: 'rw' },
            { hostPath: gradingDir, containerPath: gradingDir, mode: 'rw' },
          ],
          workdir: gradingDir,
        }),
      maxWorkers: input.graderWorkers,
      runId: harnessRunId,
      datasetName,
      predictionsPath: join(gradingDir, 'predictions.jsonl'),
      resultsPath,
      writePredictions: (path, jsonl) => input.storage.writeAtomic(path, jsonl),
      readResults: () => input.storage.read(resultsPath),
      modelNameOrPath: input.model,
      patchesByInstanceId: new Map(wave.map((item) => [instanceIdOf(item), item.artefact])),
      attempts: wave.map((item) => ({
        taskId: item.task.manifest.id,
        split: item.task.split,
        source: 'public' as const,
        attemptId: item.row.attemptId,
        artefact: item.artefact,
      })),
      taskIdPrefix: SWEBENCH_VERIFIED.taskIdPrefix,
    });
    return new Map(
      wave.map((item) => [
        item.row.attemptId,
        byInstance.get(instanceIdOf(item)) ?? infra('not in run report'),
      ]),
    );
  };

  /**
   * Remove the wave's sibling containers, whatever the harness did. Best effort: every
   * sibling is tried, and the failures are reported once (`eval-public-grader.test.ts`,
   * 'tries every sibling when an rm fails').
   */
  const sweepSiblings = async (harnessRunId: string): Promise<void> => {
    try {
      const listed = await input.containers.listContainerNames(harnessRunId);
      if (listed.exitCode !== 0) {
        throw new Error(`docker ps exited ${listed.exitCode}: ${listed.stderr.trim()}`);
      }
      const names = listed.stdout.split('\n').map((n) => n.trim());
      const failures: string[] = [];
      for (const name of names.filter((n) => isSiblingOf(n, harnessRunId))) {
        try {
          const rm = await input.containers.removeContainer(name);
          if (rm.exitCode !== 0) failures.push(`${name} exited ${rm.exitCode}`);
        } catch (err) {
          failures.push(`${name}: ${err instanceof Error ? err.message : String(err)}`);
        }
      }
      if (failures.length > 0) throw new Error(`docker rm -f failed: ${failures.join('; ')}`);
    } catch (err) {
      input.onError?.(err);
    }
  };
  // Each `grade` call (the first batch, then each re-grade) gets its own harness run id, so a
  // re-grade never reuses a container name or report path of the batch before it.
  let gradeCalls = 0;

  return {
    handles: (task) =>
      task.manifest.source.kind === 'public' &&
      task.manifest.checker.kind === 'external' &&
      task.manifest.id.startsWith(SWEBENCH_VERIFIED.taskIdPrefix),
    collect: (task, workspaceDir, signal) =>
      collectSwebenchPatch({
        sandbox: input.sandbox,
        image: task.manifest.env.image,
        workspaceDir,
        ...(task.publicMeta?.baseCommit !== undefined
          ? { baseCommit: task.publicMeta.baseCommit }
          : {}),
        signal,
      }),
    async grade(items, signal) {
      // Defence in depth: the pre-flight refused a placeholder already.
      assertHarnessImagePublished(image);
      input.onGrading?.(items.length);
      const base = gradeCalls === 0 ? input.runId : `${input.runId}-r${gradeCalls}`;
      gradeCalls += 1;
      const out = new Map<string, CheckerResult>();
      try {
        const dataset = await input.storage.read(input.harnessDatasetPath);
        if (dataset === null) {
          throw new Error(
            `harness dataset missing at ${input.harnessDatasetPath}; re-import the suite`,
          );
        }
        await input.storage.mkdir(gradingDir);
        await input.storage.writeAtomic(datasetName, dataset);
        const all = waves(items);
        for (const [k, wave] of all.entries()) {
          const harnessRunId = k === 0 ? base : `${base}-${k + 1}`;
          try {
            for (const [id, r] of await gradeWave(wave, harnessRunId, signal)) out.set(id, r);
          } catch (err) {
            input.onError?.(err);
            const detail = `swebench harness failed: ${err instanceof Error ? err.message : String(err)}`;
            for (const item of wave) out.set(item.row.attemptId, infra(detail));
          } finally {
            await sweepSiblings(harnessRunId);
          }
        }
        return out;
      } finally {
        // D10: held-out logs and predictions never outlive grading, --keep-homes or not.
        try {
          await input.storage.remove(gradingDir, { recursive: true });
        } catch (err) {
          input.onError?.(err);
        }
      }
    },
  };
}
