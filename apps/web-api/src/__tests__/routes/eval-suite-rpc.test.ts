import { existsSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { InMemorySessionStore } from '@ethosagent/core';
import { analyzeRun } from '@ethosagent/eval-harness';
import { FsStorage } from '@ethosagent/storage-fs';
import {
  EvalSuiteCompareOutputSchema,
  EvalSuiteGetRunOutputSchema,
  EvalSuiteListOutputSchema,
  EvalSuiteTrendOutputSchema,
} from '@ethosagent/web-contracts';
import { compareRuns, evalsDbPath, SQLiteEvalStore } from '@ethosagent/wiring';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createWebApi, WebTokenRepository } from '../../index';
import { HOUR, NOW, SUITE, seedRun, tasks } from '../fixtures/eval-store-seed';
import {
  makeStubAgentLoop,
  makeStubMemoryBundle,
  makeStubPersonalityRegistry,
} from '../test-helpers';

// plan 02 G1: `evalSuite.*` over HTTP, mounted by `createWebApi` and served by
// EvalSuiteService against a real `<dataDir>/evals/evals.db`.

describe('evalSuite RPC (G1)', () => {
  let dataDir: string;
  let cookie: string;

  async function boot() {
    const app = createWebApi({
      dataDir,
      sessionStore: new InMemorySessionStore(),
      memoryBundle: makeStubMemoryBundle(),
      agentLoop: makeStubAgentLoop(),
      personalities: makeStubPersonalityRegistry(),
      chatDefaults: { model: 'claude-test', provider: 'anthropic' },
    }).app;
    const tokens = new WebTokenRepository({ dataDir, storage: new FsStorage() });
    const token = await tokens.getOrCreate();
    const exchange = await app.request(`/auth/exchange?t=${token}`, {
      headers: { origin: 'http://localhost:3000', host: 'localhost:3000' },
    });
    cookie = (exchange.headers.get('set-cookie') ?? '').split(/;\s*/)[0] ?? '';
    return app;
  }

  async function call(
    app: Awaited<ReturnType<typeof boot>>,
    route: string,
    input?: unknown,
  ): Promise<unknown> {
    const res = await app.request(`/rpc/evalSuite/${route}`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        cookie,
        origin: 'http://localhost:3000',
        host: 'localhost:3000',
      },
      body: JSON.stringify(input === undefined ? {} : { json: input }),
    });
    expect(res.status).toBe(200);
    const body: unknown = await res.json();
    return typeof body === 'object' && body !== null && 'json' in body ? body.json : undefined;
  }

  beforeEach(async () => {
    dataDir = await mkdtemp(join(tmpdir(), 'ethos-eval-suite-rpc-'));
  });

  afterEach(async () => {
    await rm(dataDir, { recursive: true, force: true });
  });

  it('with no evals.db: empty answers and no file is created', async () => {
    const app = await boot();
    const trend = EvalSuiteTrendOutputSchema.parse(await call(app, 'trend', { suiteId: SUITE }));
    expect(trend.runs).toEqual([]);
    const run = EvalSuiteGetRunOutputSchema.parse(await call(app, 'getRun', { runId: 'n1' }));
    expect(run.run).toBeNull();
    const cmp = EvalSuiteCompareOutputSchema.parse(
      await call(app, 'compare', { runA: 'a', runB: 'b' }),
    );
    expect(cmp.suites).toBeNull();
    const list = EvalSuiteListOutputSchema.parse(await call(app, 'list'));
    expect(list.suites.every((s) => s.latest === null)).toBe(true);
    expect(existsSync(evalsDbPath(dataDir))).toBe(false);
  });

  it('serves the trend, the run and the compare document from a seeded evals.db', async () => {
    const store = new SQLiteEvalStore(evalsDbPath(dataDir));
    try {
      seedRun(store, {
        runId: 'w1',
        trigger: 'weekly',
        startedAt: NOW - HOUR,
        outcomes: tasks(10, 0),
      });
      seedRun(store, {
        runId: 'n1',
        trigger: 'nightly',
        startedAt: NOW,
        outcomes: tasks(10, 2),
        model: 'model-b',
      });
      analyzeRun('n1', { store, now: () => NOW });
      const app = await boot();

      const trend = EvalSuiteTrendOutputSchema.parse(
        await call(app, 'trend', { suiteId: SUITE, last: 30 }),
      );
      expect(trend.runs.map((r) => [r.runId, r.changed])).toEqual([
        ['n1', ['model']],
        ['w1', []],
      ]);
      expect(trend.latestAlert).toMatchObject({ runId: 'n1', severity: 'hard' });

      const run = EvalSuiteGetRunOutputSchema.parse(await call(app, 'getRun', { runId: 'n1' }));
      expect(run.run?.perSuite[0]?.pass1).toBe(0.8);

      const cmp = EvalSuiteCompareOutputSchema.parse(
        await call(app, 'compare', { runA: 'w1', runB: 'n1' }),
      );
      expect(cmp.suites).toEqual(compareRuns('w1', 'n1', { store }));
    } finally {
      store.close();
    }
  });
});
