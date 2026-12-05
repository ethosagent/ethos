import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { SWEBENCH_VERIFIED } from '../adapters/public-dataset';
import {
  buildSwebenchPrediction,
  checkerResultsFromRunReport,
  extractSwebenchWorkspaceFromImage,
  formatPredictionsJsonl,
  gradeSwebenchWithExec,
  materializeSwebenchVerified,
  parseSwebenchRunReport,
  SWEBENCH_CONTAINER_WORKDIR,
  SWEBENCH_NO_RESULTS_DETAIL,
  SWEBENCH_RUN_EVALUATION_LOG_DIR,
  swebenchPerInstanceLogDir,
  swebenchVerifiedAdapter,
} from '../adapters/swebench';
import type { AttemptArtefact } from '../adapters/types';
import { StubStorage } from './stub-storage';

const FIXTURE_IMAGE =
  'ghcr.io/swebbench/sweb.eval.x86_64.sympy__sympy-20590@sha256:cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc';

const DIFF_TEXT = `diff --git a/sympy/core/sympify.py b/sympy/core/sympify.py
index 111..222 100644
--- a/sympy/core/sympify.py
+++ b/sympy/core/sympify.py
@@ -1 +1 @@
-old
+new
`;

class MapStorage extends StubStorage {
  private readonly files = new Map<string, string>();

  seed(path: string, content: string): void {
    this.files.set(path, content);
  }

  override async read(path: string): Promise<string | null> {
    return this.files.get(path) ?? null;
  }

  override async exists(path: string): Promise<boolean> {
    return this.files.has(path);
  }

  override async mtime(): Promise<number | null> {
    return 1;
  }
}

describe('swebenchVerifiedAdapter', () => {
  it('materializes one fixture instance with env.image from dataset', async () => {
    const storage = new MapStorage();
    const cache = '/cache/swebench-verified';
    storage.seed(
      `${cache}/dataset.json`,
      JSON.stringify([
        {
          instance_id: 'sympy__sympy-20590',
          image: FIXTURE_IMAGE,
          problem_statement: 'Fix sympify AttributeError handling.',
        },
      ]),
    );

    const bank = await swebenchVerifiedAdapter.materialize(storage, cache, { limit: 1 });
    expect(bank.errors).toEqual([]);
    expect(bank.suites[0]?.tasks).toHaveLength(1);
    const task = bank.suites[0]?.tasks[0];
    expect(task?.manifest.env.image).toBe(FIXTURE_IMAGE);
    expect(task?.manifest.category).toBe('swebench');
    expect(task?.manifest.source.kind).toBe('public');
    expect(task?.manifest.checker.kind).toBe('external');
    expect(task?.split).toBe('heldout');
  });

  it('buildSwebenchPrediction exposes three keys and uses diff text as model_patch', () => {
    const line = buildSwebenchPrediction('sympy__sympy-20590', 'ethos-agent', DIFF_TEXT);
    expect(Object.keys(line).sort()).toEqual(['instance_id', 'model_name_or_path', 'model_patch']);
    expect(line.model_patch).toBe(DIFF_TEXT);
    expect(line.instance_id).toBe('sympy__sympy-20590');
    expect(line.model_name_or_path).toBe('ethos-agent');
  });

  it('parses run report fixtures into pass and fail per instance', async () => {
    const raw = await readFile(join(__dirname, 'fixtures', 'swebench', 'run-report.json'), 'utf8');
    const report = parseSwebenchRunReport(raw);
    expect(report).not.toBeNull();
    if (report === null) return;

    const results = checkerResultsFromRunReport(report, [
      'sympy__sympy-20590',
      'django__django-11299',
    ]);
    expect(results.get('sympy__sympy-20590')?.pass).toBe(true);
    expect(results.get('django__django-11299')?.pass).toBe(false);
    expect(results.get('django__django-11299')?.detail).toBe('unresolved');
  });

  it('writes predictions JSONL before invoking the harness', async () => {
    const attempts: AttemptArtefact[] = [
      {
        taskId: 'engineer/swebench/sympy__sympy-20590',
        split: 'heldout',
        source: 'public',
      },
    ];
    const argvLog: string[][] = [];
    let writtenPath = '';
    let writtenBody = '';
    await gradeSwebenchWithExec({
      exec: async (args) => {
        argvLog.push(args);
        return { exitCode: 0, stdout: '' };
      },
      maxWorkers: 4,
      runId: 'ethos-run-1',
      datasetName: 'princeton-nlp/SWE-bench_Verified',
      predictionsPath: '/tmp/preds.jsonl',
      resultsPath: '/tmp/results.json',
      writePredictions: async (path, jsonl) => {
        writtenPath = path;
        writtenBody = jsonl;
      },
      readResults: async () =>
        JSON.stringify({
          schema_version: 2,
          resolved_ids: ['sympy__sympy-20590'],
          unresolved_ids: [],
          error_ids: [],
          infra_failure_ids: [],
          completed_ids: ['sympy__sympy-20590'],
          resolved_instances: 1,
        }),
      modelNameOrPath: 'ethos-agent',
      patchesByInstanceId: new Map([['sympy__sympy-20590', DIFF_TEXT]]),
      attempts,
    });

    expect(writtenPath).toBe('/tmp/preds.jsonl');
    expect(writtenBody).toBe(
      formatPredictionsJsonl([
        buildSwebenchPrediction('sympy__sympy-20590', 'ethos-agent', DIFF_TEXT),
      ]),
    );
    expect(argvLog).toHaveLength(1);
    expect(argvLog[0]?.[0]).toBe('python');
  });

  it('exec failure with no results marks infra on attempts', async () => {
    const attempts: AttemptArtefact[] = [
      {
        taskId: 'engineer/swebench/sympy__sympy-20590',
        split: 'heldout',
        source: 'public',
      },
    ];
    const results = await gradeSwebenchWithExec({
      exec: async () => ({ exitCode: 1, stdout: '' }),
      maxWorkers: 4,
      runId: 'ethos-run-1',
      datasetName: 'princeton-nlp/SWE-bench_Verified',
      predictionsPath: '/tmp/preds.jsonl',
      resultsPath: '/tmp/results.json',
      writePredictions: async () => {},
      readResults: async () => null,
      modelNameOrPath: 'ethos-agent',
      patchesByInstanceId: new Map([['sympy__sympy-20590', DIFF_TEXT]]),
      attempts,
    });

    const row = results.get('sympy__sympy-20590');
    expect(row?.infra).toBe(true);
    expect(row?.detail).toBe(SWEBENCH_NO_RESULTS_DETAIL);
  });

  it('non-zero harness exit marks every instance infra even with a readable report', async () => {
    const raw = await readFile(join(__dirname, 'fixtures', 'swebench', 'run-report.json'), 'utf8');
    const attempts: AttemptArtefact[] = [
      {
        taskId: 'engineer/swebench/sympy__sympy-20590',
        split: 'heldout',
        source: 'public',
      },
      {
        taskId: 'engineer/swebench/django__django-11299',
        split: 'heldout',
        source: 'public',
      },
    ];
    const results = await gradeSwebenchWithExec({
      exec: async () => ({ exitCode: 2, stdout: 'harness complained' }),
      maxWorkers: 4,
      runId: 'ethos-run-2',
      datasetName: 'princeton-nlp/SWE-bench_Verified',
      predictionsPath: '/tmp/preds.jsonl',
      resultsPath: '/tmp/ethos-agent.ethos-run-2.json',
      writePredictions: async () => {},
      readResults: async () => raw,
      modelNameOrPath: 'ethos-agent',
      patchesByInstanceId: new Map([
        ['sympy__sympy-20590', DIFF_TEXT],
        ['django__django-11299', ''],
      ]),
      attempts,
    });

    for (const id of ['sympy__sympy-20590', 'django__django-11299']) {
      expect(results.get(id)?.pass).toBe(false);
      expect(results.get(id)?.infra).toBe(true);
      expect(results.get(id)?.detail).toContain('exited 2');
    }
  });

  it('an instance missing from the run report is infra, not an agent fail', async () => {
    const raw = await readFile(join(__dirname, 'fixtures', 'swebench', 'run-report.json'), 'utf8');
    const report = parseSwebenchRunReport(raw);
    expect(report).not.toBeNull();
    if (report === null) return;

    const results = checkerResultsFromRunReport(report, [
      'sympy__sympy-20590',
      'astropy__astropy-12907',
    ]);
    expect(results.get('sympy__sympy-20590')?.pass).toBe(true);
    expect(results.get('astropy__astropy-12907')?.pass).toBe(false);
    expect(results.get('astropy__astropy-12907')?.infra).toBe(true);
    expect(results.get('astropy__astropy-12907')?.detail).toBe('not in run report');
  });

  it('extractSwebenchWorkspaceFromImage runs docker create, docker cp, then docker rm', async () => {
    const argvLog: string[][] = [];
    await extractSwebenchWorkspaceFromImage({
      exec: async (args) => {
        argvLog.push(args);
        if (args[0] === 'docker' && args[1] === 'create') {
          return { exitCode: 0, stdout: 'container-abc123\n' };
        }
        return { exitCode: 0, stdout: '' };
      },
      image: FIXTURE_IMAGE,
      containerName: 'ethos-swebench-sympy',
      workspaceDir: '/homes/run1/workspace',
    });

    expect(argvLog).toHaveLength(3);
    expect(argvLog[0]).toEqual([
      'docker',
      'create',
      '--name',
      'ethos-swebench-sympy',
      FIXTURE_IMAGE,
    ]);
    expect(argvLog[1]?.[0]).toBe('docker');
    expect(argvLog[1]?.[1]).toBe('cp');
    expect(argvLog[1]?.[2]).toBe(`container-abc123:${SWEBENCH_CONTAINER_WORKDIR}/.`);
    expect(argvLog[1]?.[3]).toBe('/homes/run1/workspace');
  });

  it('extractSwebenchWorkspaceFromImage removes the container even when cp fails', async () => {
    const argvLog: string[][] = [];
    await extractSwebenchWorkspaceFromImage({
      exec: async (args) => {
        argvLog.push(args);
        if (args[1] === 'create') return { exitCode: 0, stdout: 'container-abc123\n' };
        if (args[1] === 'cp') return { exitCode: 1, stdout: '' };
        return { exitCode: 0, stdout: '' };
      },
      image: FIXTURE_IMAGE,
      containerName: 'ethos-swebench-sympy',
      workspaceDir: '/homes/run1/workspace',
    });
    expect(argvLog.map((a) => a[1])).toEqual(['create', 'cp', 'rm']);
    expect(argvLog[2]).toEqual(['docker', 'rm', '-f', 'container-abc123']);
  });

  it('extractSwebenchWorkspaceFromImage reports a failing docker rm instead of swallowing it', async () => {
    const result = await extractSwebenchWorkspaceFromImage({
      exec: async (args) => {
        if (args[1] === 'create') return { exitCode: 0, stdout: 'cid\n' };
        if (args[1] === 'rm') return { exitCode: 125, stdout: '' };
        return { exitCode: 0, stdout: '' };
      },
      image: FIXTURE_IMAGE,
      containerName: 'n',
      workspaceDir: '/w',
    });
    expect(result.rmExitCode).toBe(125);
    const thrown = await extractSwebenchWorkspaceFromImage({
      exec: async (args) => {
        if (args[1] === 'rm') throw new Error('docker gone');
        return { exitCode: 0, stdout: 'cid\n' };
      },
      image: FIXTURE_IMAGE,
      containerName: 'n',
      workspaceDir: '/w',
    });
    expect(thrown.rmExitCode).toBe(-1);
  });

  it('extractSwebenchWorkspaceFromImage removes the container when cp throws', async () => {
    const argvLog: string[][] = [];
    await expect(
      extractSwebenchWorkspaceFromImage({
        exec: async (args) => {
          argvLog.push(args);
          if (args[1] === 'cp') throw new Error('docker gone');
          return { exitCode: 0, stdout: 'cid\n' };
        },
        image: FIXTURE_IMAGE,
        containerName: 'n',
        workspaceDir: '/w',
      }),
    ).rejects.toThrow('docker gone');
    expect(argvLog.at(-1)).toEqual(['docker', 'rm', '-f', 'cid']);
  });

  it('adapter revision is the pinned dataset revision', () => {
    expect(swebenchVerifiedAdapter.revision).toBe(SWEBENCH_VERIFIED.revision);
  });

  it('swebenchPerInstanceLogDir uses logs/run_evaluation', () => {
    expect(swebenchPerInstanceLogDir('run-42', 'org/model', 'sympy__sympy-20590')).toBe(
      `${SWEBENCH_RUN_EVALUATION_LOG_DIR}/run-42/org__model/sympy__sympy-20590`,
    );
  });

  it('materializeSwebenchVerified respects limit', async () => {
    const storage = new MapStorage();
    const cache = '/cache/swebench';
    storage.seed(
      `${cache}/dataset.json`,
      JSON.stringify([
        {
          instance_id: 'a__a-1',
          image: FIXTURE_IMAGE,
          problem_statement: 'one',
        },
        {
          instance_id: 'b__b-2',
          image: FIXTURE_IMAGE,
          problem_statement: 'two',
        },
      ]),
    );
    const bank = await materializeSwebenchVerified(storage, cache, 'v5.0.1', { limit: 1 });
    expect(bank.suites[0]?.tasks).toHaveLength(1);
    expect(bank.suites[0]?.tasks[0]?.manifest.id).toBe('engineer/swebench/a__a-1');
  });
});
