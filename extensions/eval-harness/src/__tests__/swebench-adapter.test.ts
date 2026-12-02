import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { Storage } from '@ethosagent/types';
import { describe, expect, it } from 'vitest';
import {
  SWEBENCH_NO_RESULTS_DETAIL,
  buildSwebenchPrediction,
  checkerResultsFromRunReport,
  gradeSwebenchWithExec,
  materializeSwebenchVerified,
  parseSwebenchRunReport,
  swebenchVerifiedAdapter,
} from '../adapters/swebench';
import type { AttemptArtefact } from '../adapters/types';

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

class MapStorage implements Storage {
  private readonly files = new Map<string, string>();

  seed(path: string, content: string): void {
    this.files.set(path, content);
  }

  mkdir(): Promise<void> {
    return Promise.resolve();
  }

  read(path: string): Promise<string | null> {
    return Promise.resolve(this.files.get(path) ?? null);
  }

  readBytes(): Promise<Uint8Array | null> {
    return Promise.resolve(null);
  }

  exists(path: string): Promise<boolean> {
    return Promise.resolve(this.files.has(path));
  }

  mtime(): Promise<number | null> {
    return Promise.resolve(1);
  }

  list(): Promise<string[]> {
    return Promise.resolve([]);
  }

  write(): Promise<void> {
    return Promise.resolve();
  }

  writeBytes(): Promise<void> {
    return Promise.resolve();
  }

  remove(): Promise<void> {
    return Promise.resolve();
  }

  rename(): Promise<void> {
    return Promise.resolve();
  }

  copy(): Promise<void> {
    return Promise.resolve();
  }

  listDir(): Promise<never[]> {
    return Promise.resolve([]);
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

  it('exec failure with no results marks infra on attempts', async () => {
    const attempts: AttemptArtefact[] = [
      {
        taskId: 'engineer/swebench/sympy__sympy-20590',
        split: 'heldout',
        source: 'public',
      },
    ];
    const argvLog: string[][] = [];
    const results = await gradeSwebenchWithExec({
      exec: async (args) => {
        argvLog.push(args);
        return { exitCode: 1, stdout: '' };
      },
      maxWorkers: 4,
      runId: 'ethos-run-1',
      datasetName: 'princeton-nlp/SWE-bench_Verified',
      predictionsPath: '/tmp/preds.jsonl',
      resultsPath: '/tmp/results.json',
      readResults: async () => null,
      modelNameOrPath: 'ethos-agent',
      patchesByInstanceId: new Map([['sympy__sympy-20590', DIFF_TEXT]]),
      attempts,
    });

    expect(argvLog[0]).toContain('--max_workers');
    expect(argvLog[0]?.[argvLog[0].indexOf('--max_workers') + 1]).toBe('4');
    const row = results.get('sympy__sympy-20590');
    expect(row?.infra).toBe(true);
    expect(row?.detail).toBe(SWEBENCH_NO_RESULTS_DETAIL);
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