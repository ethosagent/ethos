import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { SWEBENCH_VERIFIED } from '../adapters/public-dataset';
import {
  buildSwebenchPrediction,
  checkerResultsFromRunReport,
  collectSwebenchPatch,
  extractSwebenchWorkspaceFromImage,
  formatPredictionsJsonl,
  gradeSwebenchWithExec,
  materializeSwebenchVerified,
  parseSwebenchRunReport,
  SWEBENCH_CONTAINER_WORKDIR,
  SWEBENCH_NO_RESULTS_DETAIL,
  SWEBENCH_RUN_EVALUATION_LOG_DIR,
  type SwebenchWorkspaceDocker,
  swebenchPerInstanceLogDir,
  swebenchVerifiedAdapter,
} from '../adapters/swebench';
import type { AttemptArtefact, PublicGradeSandbox } from '../adapters/types';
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
    expect(task?.publicMeta).toBeUndefined();
  });

  it('carries base_commit onto the task for patch collection, and refuses a malformed one', async () => {
    const storage = new MapStorage();
    const cache = '/cache/swebench-verified';
    const base = { instance_id: 'a__a-1', image: FIXTURE_IMAGE, problem_statement: 'one' };
    storage.seed(
      `${cache}/dataset.json`,
      JSON.stringify([{ ...base, base_commit: 'a'.repeat(40) }]),
    );
    const bank = await swebenchVerifiedAdapter.materialize(storage, cache, {});
    expect(bank.suites[0]?.tasks[0]?.publicMeta).toEqual({ baseCommit: 'a'.repeat(40) });

    storage.seed(`${cache}/dataset.json`, JSON.stringify([{ ...base, base_commit: 'main' }]));
    const bad = await swebenchVerifiedAdapter.materialize(storage, cache, {});
    expect(bad.errors[0]?.path).toBe('0.base_commit');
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

  function fakeDocker(
    log: string[],
    over: {
      create?: number;
      cp?: number | 'throw';
      rm?: number | 'throw';
    } = {},
  ): SwebenchWorkspaceDocker {
    return {
      createContainer: async (name, image) => {
        log.push(`create ${name} ${image}`);
        return { exitCode: over.create ?? 0, stdout: 'container-abc123\n' };
      },
      cpOut: async (container, src, dest, allowedRoot) => {
        log.push(`cp ${container}:${src} ${dest} within ${allowedRoot}`);
        if (over.cp === 'throw') throw new Error('docker gone');
        return { exitCode: over.cp ?? 0, stdout: '' };
      },
      removeContainer: async (container) => {
        log.push(`rm ${container}`);
        if (over.rm === 'throw') throw new Error('docker gone');
        return { exitCode: over.rm ?? 0, stdout: '' };
      },
    };
  }
  const extractOpts = {
    image: FIXTURE_IMAGE,
    containerName: 'n',
    workspaceDir: '/w/a/workspace',
    allowedRoot: '/w',
  };

  it('extractSwebenchWorkspaceFromImage runs create, cp out of /testbed into the allowed root, then rm', async () => {
    const log: string[] = [];
    await extractSwebenchWorkspaceFromImage({
      docker: fakeDocker(log),
      image: FIXTURE_IMAGE,
      containerName: 'ethos-swebench-sympy',
      workspaceDir: '/homes/run1/workspace',
      allowedRoot: '/homes',
    });
    expect(log).toEqual([
      `create ethos-swebench-sympy ${FIXTURE_IMAGE}`,
      `cp container-abc123:${SWEBENCH_CONTAINER_WORKDIR}/. /homes/run1/workspace within /homes`,
      'rm container-abc123',
    ]);
  });

  it('extractSwebenchWorkspaceFromImage removes the container even when cp fails', async () => {
    const log: string[] = [];
    const result = await extractSwebenchWorkspaceFromImage({
      docker: fakeDocker(log, { cp: 1 }),
      ...extractOpts,
    });
    expect(log.map((l) => l.split(' ')[0])).toEqual(['create', 'cp', 'rm']);
    expect(result.cpExitCode).toBe(1);
  });

  it('extractSwebenchWorkspaceFromImage reports a failing docker rm instead of swallowing it', async () => {
    const failing = await extractSwebenchWorkspaceFromImage({
      docker: fakeDocker([], { rm: 125 }),
      ...extractOpts,
    });
    expect(failing.rmExitCode).toBe(125);
    const thrown = await extractSwebenchWorkspaceFromImage({
      docker: fakeDocker([], { rm: 'throw' }),
      ...extractOpts,
    });
    expect(thrown.rmExitCode).toBe(-1);
  });

  it('extractSwebenchWorkspaceFromImage removes the container when cp throws', async () => {
    const log: string[] = [];
    await expect(
      extractSwebenchWorkspaceFromImage({
        docker: fakeDocker(log, { cp: 'throw' }),
        ...extractOpts,
      }),
    ).rejects.toThrow('docker gone');
    expect(log.at(-1)).toBe('rm container-abc123');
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

describe('collectSwebenchPatch (plan 02b D8)', () => {
  type RunCall = { image: string; cmd: string[]; opts: Parameters<PublicGradeSandbox['run']>[2] };
  function sandbox(result: { exitCode: number; stdout: string; stderr: string }) {
    const calls: RunCall[] = [];
    const run: PublicGradeSandbox['run'] = async (image, cmd, opts) => {
      calls.push({ image, cmd, opts });
      return result;
    };
    return { calls, sandbox: { run } };
  }

  const BASE = 'd16bfe05a744909de4b27f5875fe0d4ed41ce607';

  it('mounts the workspace ro at /testbed, sets GIT_OPTIONAL_LOCKS=0 and returns the patch', async () => {
    const s = sandbox({ exitCode: 0, stdout: DIFF_TEXT, stderr: '' });
    const got = await collectSwebenchPatch({
      sandbox: s.sandbox,
      image: FIXTURE_IMAGE,
      workspaceDir: '/home/h/ws',
      baseCommit: BASE,
    });
    expect(got).toEqual({ artefact: DIFF_TEXT });
    expect(s.calls).toHaveLength(1);
    const call = s.calls[0] as RunCall;
    expect(call.image).toBe(FIXTURE_IMAGE);
    expect(call.opts).toMatchObject({
      mounts: [{ hostPath: '/home/h/ws', containerPath: SWEBENCH_CONTAINER_WORKDIR, mode: 'ro' }],
      networkMode: 'none',
      requireDigest: true,
      workdir: SWEBENCH_CONTAINER_WORKDIR,
    });
    expect(call.opts?.env).toContain('GIT_OPTIONAL_LOCKS=0');
    // I4: against the instance's base commit, so the agent's own commits stay in the patch.
    expect(call.opts?.env).toContain(`ETHOS_BASE_REV=${BASE}`);
    const script = call.cmd.join(' ');
    expect(script).toContain("safe.directory='*'");
    expect(script).toContain('core.attributesFile=/dev/null');
    expect(script).toContain('core.fsmonitor=false');
    expect(script).toContain('diff --no-ext-diff --no-textconv --binary "$ETHOS_BASE_REV"');
    expect(script).toContain('ls-files --others --exclude-standard -z');
    expect(script).toContain('diff --no-ext-diff --no-textconv --no-index --binary /dev/null');
  });

  it('an empty patch is a valid prediction', async () => {
    const s = sandbox({ exitCode: 0, stdout: '', stderr: '' });
    expect(
      await collectSwebenchPatch({
        sandbox: s.sandbox,
        image: FIXTURE_IMAGE,
        workspaceDir: '/w',
        baseCommit: BASE,
      }),
    ).toEqual({ artefact: '' });
  });

  it('without a base commit (an older import) diffs against HEAD and says so in a note', async () => {
    const s = sandbox({ exitCode: 0, stdout: DIFF_TEXT, stderr: '' });
    const got = await collectSwebenchPatch({
      sandbox: s.sandbox,
      image: FIXTURE_IMAGE,
      workspaceDir: '/w',
    });
    expect(got).toEqual({
      artefact: DIFF_TEXT,
      note: expect.stringMatching(/no base_commit.*HEAD/),
    });
    expect(s.calls[0]?.opts?.env).toContain('ETHOS_BASE_REV=HEAD');
  });

  it('refuses a base commit that is not a full hex sha without running anything', async () => {
    const s = sandbox({ exitCode: 0, stdout: '', stderr: '' });
    const got = await collectSwebenchPatch({
      sandbox: s.sandbox,
      image: FIXTURE_IMAGE,
      workspaceDir: '/w',
      baseCommit: 'HEAD; rm -rf /',
    });
    expect(got).toMatchObject({ infra: true });
    expect(s.calls).toHaveLength(0);
  });

  it('a failed git run is infra, not a fail', async () => {
    const s = sandbox({ exitCode: 128, stdout: '', stderr: 'fatal: not a git repository' });
    const got = await collectSwebenchPatch({
      sandbox: s.sandbox,
      image: FIXTURE_IMAGE,
      workspaceDir: '/w',
    });
    expect(got).toMatchObject({ pass: false, infra: true });
    expect('detail' in got ? got.detail : '').toContain('not a git repository');
  });
});
