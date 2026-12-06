// plan 02b S6: `EvalSuiteService.importPublic` runs `importPublicSuite` in the background, one at a
// time, with its state in memory. The importer is a stub with the real signature.

import { mkdtempSync, rmSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import type { EthosConfig } from '@ethosagent/config';
import { FsStorage } from '@ethosagent/storage-fs';
import { EthosError } from '@ethosagent/types';
import { EvalPublicSuiteIdSchema, EvalSuiteImportOutputSchema } from '@ethosagent/web-contracts';
import {
  type ImportPublicSuiteOptions,
  type ImportSummary,
  PUBLIC_DATASETS,
} from '@ethosagent/wiring';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { type EvalSuiteRunDeps, EvalSuiteService } from '../../services/eval-suite.service';

const config: EthosConfig = {
  provider: 'anthropic',
  model: 'm',
  apiKey: 'sk',
  personality: 'engineer',
};
let dataDir: string;
beforeEach(() => {
  dataDir = mkdtempSync(join(tmpdir(), 'eval-suite-import-'));
});
afterEach(() => rmSync(dataDir, { recursive: true, force: true }));

function controllableImport() {
  const calls: Array<{ suiteId: string; options: ImportPublicSuiteOptions }> = [];
  let settle: { resolve: (s: ImportSummary) => void; reject: (e: unknown) => void } | undefined;
  const importPublicSuite = vi.fn(
    (_c: EthosConfig, suiteId: string, options: ImportPublicSuiteOptions) => {
      calls.push({ suiteId, options });
      return new Promise<ImportSummary>((resolve, reject) => {
        settle = { resolve, reject };
      });
    },
  );
  return { importPublicSuite, calls, settle: () => settle };
}

function service(importer: EvalSuiteRunDeps['importPublicSuite'], onError?: (e: unknown) => void) {
  return new EvalSuiteService({
    dataDir,
    storage: new FsStorage(),
    now: () => 42,
    listSuites: async () => [],
    run: {
      loadConfig: async () => config,
      runEvalSuite: async () => {
        throw new Error('unused');
      },
      importPublicSuite: importer,
      dockerAvailable: async () => true,
      ethosVersion: '9.9.9',
      ...(onError ? { onError } : {}),
    },
  });
}

const flush = () => new Promise((r) => setTimeout(r, 5));
const summary: ImportSummary = {
  suiteId: 'swebench-verified',
  revision: 'r',
  imported: 3,
  rows: 500,
  unknownDifficulty: 0,
};

describe('EvalSuiteService.importPublic', () => {
  it('is idle before any import, and the contract accepts every state', async () => {
    const svc = service(controllableImport().importPublicSuite);
    expect(svc.importState()).toEqual({ state: { state: 'idle' } });
    expect(EvalSuiteImportOutputSchema.safeParse(svc.importState()).success).toBe(true);
  });

  it('moves running → done with the imported row count, into the service dataDir', async () => {
    const imp = controllableImport();
    const svc = service(imp.importPublicSuite);
    const started = await svc.importPublic({ suiteId: 'swebench-verified', limit: 3 });
    expect(started.state).toMatchObject({
      state: 'running',
      suiteId: 'swebench-verified',
      limit: 3,
    });
    expect(imp.calls[0]?.options).toMatchObject({ limit: 3, dataDir });
    expect(svc.importState().state.state).toBe('running');
    imp.settle()?.resolve(summary);
    await flush();
    expect(svc.importState().state).toMatchObject({
      state: 'done',
      imported: 3,
      rows: 500,
      finishedAt: 42,
    });
  });

  it('refuses a second import while one runs, including two in the same tick', async () => {
    const imp = controllableImport();
    const svc = service(imp.importPublicSuite);
    const results = await Promise.allSettled([
      svc.importPublic({ suiteId: 'swebench-verified' }),
      svc.importPublic({ suiteId: 'swebench-verified' }),
    ]);
    expect(results.map((r) => r.status).sort()).toEqual(['fulfilled', 'rejected']);
    expect(imp.importPublicSuite).toHaveBeenCalledTimes(1);
    imp.settle()?.resolve(summary);
    await flush();
    // Settled: a new import is allowed again.
    await expect(svc.importPublic({ suiteId: 'swebench-verified' })).resolves.toBeDefined();
  });

  it('shows an EthosError as its message, never a stack', async () => {
    const imp = controllableImport();
    const svc = service(imp.importPublicSuite);
    await svc.importPublic({ suiteId: 'swebench-verified' });
    imp.settle()?.reject(
      new EthosError({
        code: 'INVALID_INPUT',
        cause: 'the SWE-bench harness image is not published yet',
        action: 'Publish it.',
      }),
    );
    await flush();
    const state = svc.importState().state;
    expect(state).toMatchObject({ state: 'failed' });
    expect(state.error).toBe('the SWE-bench harness image is not published yet Publish it.');
  });

  it('redacts the home directory to ~ and strips URL query strings before the browser sees them', async () => {
    const imp = controllableImport();
    const svc = service(imp.importPublicSuite);
    await svc.importPublic({ suiteId: 'swebench-verified' });
    imp.settle()?.reject(
      new EthosError({
        code: 'INVALID_INPUT',
        cause: `cannot download https://hf.co/d/x.parquet?token=abc&sig=1 into ${homedir()}/.ethos/evals/cache`,
        action: `Delete ${homedir()}/.ethos/evals/cache/.import-1 by hand.`,
      }),
    );
    await flush();
    const error = svc.importState().state.error ?? '';
    expect(error).toBe(
      'cannot download https://hf.co/d/x.parquet into ~/.ethos/evals/cache Delete ~/.ethos/evals/cache/.import-1 by hand.',
    );
  });

  it('hides a raw error behind a fixed text and reports it to onError', async () => {
    const imp = controllableImport();
    const onError = vi.fn();
    const svc = service(imp.importPublicSuite, onError);
    await svc.importPublic({ suiteId: 'swebench-verified' });
    imp.settle()?.reject(new Error('secret path /home/x'));
    await flush();
    expect(svc.importState().state.error).not.toContain('secret');
    expect(onError).toHaveBeenCalledTimes(1);
  });

  it('a synchronous throw fails the import with the generic text and frees the slot', async () => {
    const onError = vi.fn();
    const throwing = (): Promise<ImportSummary> => {
      throw new Error('boom /secret/path');
    };
    const svc = service(throwing, onError);
    await svc.importPublic({ suiteId: 'swebench-verified' });
    await flush();
    const state = svc.importState().state;
    expect(state.state).toBe('failed');
    expect(state.error).toBe('The import stopped with an internal error. See the ethos serve log.');
    expect(onError).toHaveBeenCalledTimes(1);
    // Not stuck on `running`: a second import is accepted.
    await expect(svc.importPublic({ suiteId: 'swebench-verified' })).resolves.toBeDefined();
  });

  it('knows exactly the public suites wiring imports', () => {
    expect([...EvalPublicSuiteIdSchema.options].sort()).toEqual(
      Object.keys(PUBLIC_DATASETS).sort(),
    );
  });
});

describe('EvalSuiteService progress.gradingAttempts', () => {
  it('is null until wiring reports a grading batch, then its size', async () => {
    let deps: Parameters<EvalSuiteRunDeps['runEvalSuite']>[2] | undefined;
    const svc = new EvalSuiteService({
      dataDir,
      storage: new FsStorage(),
      listSuites: async () => [],
      run: {
        loadConfig: async () => config,
        runEvalSuite: (_c, _s, d) => {
          deps = d;
          d.onStart?.({ runId: 'g1', plannedAttempts: 5 });
          return new Promise(() => {});
        },
        importPublicSuite: controllableImport().importPublicSuite,
        dockerAvailable: async () => true,
        ethosVersion: '1',
      },
    });
    await svc.start({ suites: ['swebench-verified'], split: 'all' });
    expect(svc.progress({ runId: 'g1' }).progress?.gradingAttempts).toBeNull();
    deps?.onGrading?.(4);
    expect(svc.progress({ runId: 'g1' }).progress?.gradingAttempts).toBe(4);
  });
});
