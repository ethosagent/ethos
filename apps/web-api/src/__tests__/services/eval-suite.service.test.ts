// plan 02 G1: `EvalSuiteService` serves the documents `ethos eval trend|compare
// --json` print (both through the @ethosagent/wiring views), over a real
// temporary `evals.db`. An absent `evals.db` answers empty and is never created.

import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { analyzeRun } from '@ethosagent/eval-harness';
import { FsStorage } from '@ethosagent/storage-fs';
import {
  EvalSuiteCompareOutputSchema,
  EvalSuiteGetRunOutputSchema,
  EvalSuiteListOutputSchema,
  EvalSuiteTrendOutputSchema,
} from '@ethosagent/web-contracts';
import {
  compareRuns,
  type EvalSuiteListing,
  type EvalSuiteReader,
  evalsDbPath,
  evalTrend,
  SQLiteEvalStore,
} from '@ethosagent/wiring';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { EvalSuiteService } from '../../services/eval-suite.service';
import { HOUR, NOW, SUITE, seedRun, tasks } from '../fixtures/eval-store-seed';

const listing = (suiteId: string, extra: Partial<EvalSuiteListing> = {}): EvalSuiteListing => ({
  suiteId,
  source: 'builtin',
  personality: suiteId,
  version: '1',
  tasks: { train: 8, heldout: 2 },
  personalityInstalled: true,
  ...extra,
});

let dataDir: string;

function service(): EvalSuiteService {
  return new EvalSuiteService({
    dataDir,
    storage: new FsStorage(),
    now: () => NOW + 2 * HOUR,
    listSuites: async () => [listing(SUITE), listing('coach', { loadError: 'bad yaml' })],
  });
}

beforeEach(() => {
  dataDir = mkdtempSync(join(tmpdir(), 'eval-suite-service-'));
});

afterEach(() => {
  rmSync(dataDir, { recursive: true, force: true });
});

describe('EvalSuiteService without evals.db', () => {
  it('answers empty on every route and creates no file', async () => {
    const svc = service();
    const list = await svc.list();
    expect(list.suites.map((s) => [s.suiteId, s.latest])).toEqual([
      [SUITE, null],
      ['coach', null],
    ]);
    expect(list.suites[1]?.loadError).toBe('bad yaml');
    expect(await svc.trend({ suiteId: SUITE })).toEqual({
      suiteId: SUITE,
      runs: [],
      latestAlert: null,
      taskCounts: { flaky: 0, saturated: 0, retired: 0 },
    });
    expect(await svc.getRun({ runId: 'n1' })).toEqual({ run: null });
    expect(await svc.compare({ runA: 'a', runB: 'b' })).toEqual({
      runA: 'a',
      runB: 'b',
      suites: null,
    });
    expect(existsSync(join(dataDir, 'evals'))).toBe(false);
  });
});

describe('EvalSuiteService over a seeded evals.db', () => {
  let store: SQLiteEvalStore;

  beforeEach(() => {
    store = new SQLiteEvalStore(evalsDbPath(dataDir));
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
    seedRun(store, {
      runId: 'adhoc',
      trigger: 'cli',
      startedAt: NOW + HOUR,
      outcomes: tasks(10, 0),
    });
    analyzeRun('n1', { store, now: () => NOW });
  });

  afterEach(() => {
    store.close();
  });

  it('list: the latest scheduled run (never the newer cli run), its age and alert', async () => {
    const out = await service().list();
    expect(EvalSuiteListOutputSchema.safeParse(out).success).toBe(true);
    const engineer = out.suites.find((s) => s.suiteId === SUITE);
    expect(engineer?.latest).toMatchObject({
      runId: 'n1',
      trigger: 'nightly',
      pass1: 0.8,
      ageMs: 2 * HOUR,
    });
    expect(engineer?.latest?.alert).toMatchObject({
      severity: 'hard',
      baselineRunId: 'w1',
      changed: ['model'],
    });
    expect(engineer?.loadError).toBeNull();
  });

  it('trend: the wiring view the CLI prints, newest first, with changed fields and alerts', async () => {
    const out = await service().trend({ suiteId: SUITE, last: 5 });
    expect(EvalSuiteTrendOutputSchema.safeParse(out).success).toBe(true);
    expect(out).toEqual(evalTrend(store, SUITE, 5));
    expect(out.runs.map((r) => [r.runId, r.changed])).toEqual([
      ['adhoc', ['model']],
      ['n1', ['model']],
      ['w1', []],
    ]);
    expect(out.runs[1]?.alert?.severity).toBe('hard');
    expect(out.latestAlert?.runId).toBe('n1');
  });

  it('trend: defaults to the CLI default of 10 runs', async () => {
    for (let i = 0; i < 12; i++) {
      seedRun(store, {
        runId: `x${i}`,
        trigger: 'nightly',
        startedAt: NOW + (2 + i) * HOUR,
        outcomes: tasks(4, 0),
      });
    }
    expect((await service().trend({ suiteId: SUITE })).runs).toHaveLength(10);
  });

  it('getRun: summary, per-suite scores and alerts', async () => {
    const out = await service().getRun({ runId: 'n1' });
    expect(EvalSuiteGetRunOutputSchema.safeParse(out).success).toBe(true);
    expect(out.run).toMatchObject({ runId: 'n1', trigger: 'nightly', status: 'completed' });
    expect(out.run?.perSuite[0]).toMatchObject({ suiteId: SUITE, pass1: 0.8, split: 'all' });
    expect(out.run?.alerts.map((a) => a.runId)).toEqual(['n1']);
    expect((await service().getRun({ runId: 'zzz' })).run).toBeNull();
  });

  it('compare: exactly compareRuns, as ethos eval compare --json prints it', async () => {
    const out = await service().compare({ runA: 'w1', runB: 'n1' });
    expect(EvalSuiteCompareOutputSchema.safeParse(out).success).toBe(true);
    expect(out).toEqual({ runA: 'w1', runB: 'n1', suites: compareRuns('w1', 'n1', { store }) });
    expect(out.suites?.[0]).toMatchObject({ suiteId: SUITE, changed: ['model'] });
    expect((await service().compare({ runA: 'w1', runB: 'zzz' })).suites).toBeNull();
  });
});

describe('EvalSuiteService closes the reader it opens (G1a minor 1)', () => {
  function spyReader(throwing: boolean) {
    const close = vi.fn();
    const fail = () => {
      if (throwing) throw new Error('read failed');
      return [];
    };
    const reader: EvalSuiteReader = {
      run: () => {
        if (throwing) throw new Error('read failed');
        return null;
      },
      attempts: fail,
      recentRuns: fail,
      latestRun: () => {
        if (throwing) throw new Error('read failed');
        return null;
      },
      taskStatus: () => null,
      taskStatusesForSuite: fail,
      alerts: fail,
      latestAlert: () => {
        if (throwing) throw new Error('read failed');
        return null;
      },
      close,
    };
    const openReader = vi.fn(async () => reader);
    const svc = new EvalSuiteService({
      dataDir,
      storage: new FsStorage(),
      listSuites: async () => [listing(SUITE)],
      openReader,
    });
    return { svc, close, openReader };
  }

  const routes: Array<[string, (svc: EvalSuiteService) => Promise<unknown>]> = [
    ['list', (svc) => svc.list()],
    ['trend', (svc) => svc.trend({ suiteId: SUITE })],
    ['getRun', (svc) => svc.getRun({ runId: 'n1' })],
    ['compare', (svc) => svc.compare({ runA: 'a', runB: 'b' })],
  ];

  for (const [name, call] of routes) {
    it(`${name}: close() runs once when the read succeeds`, async () => {
      const { svc, close, openReader } = spyReader(false);
      await call(svc);
      expect(openReader).toHaveBeenCalledTimes(1);
      expect(close).toHaveBeenCalledTimes(1);
    });

    it(`${name}: close() runs once when the read throws`, async () => {
      const { svc, close } = spyReader(true);
      await expect(call(svc)).rejects.toThrow('read failed');
      expect(close).toHaveBeenCalledTimes(1);
    });
  }
});
