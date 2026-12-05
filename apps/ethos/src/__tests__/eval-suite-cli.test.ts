// plan 02 F5 (D20, U14): `ethos eval suite list|run`, `eval trend`, `eval
// compare`, and the Eval line of `ethos status` and the weekly digest. Driven
// with a stub `runEvalSuite` (no Docker, no provider) over a real `evals.db`
// in a temp dir, so "writes no alert row" is checked against the real table.

import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { EthosConfig } from '@ethosagent/config';
import type { AttemptOutcome, RunSpec, RunSummary, SuiteScore } from '@ethosagent/eval-harness';
import Database from '@ethosagent/sqlite';
import { EthosError } from '@ethosagent/types';
import { evalsDbPath, SQLiteEvalStore } from '@ethosagent/wiring';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  CLI_SAMPLE_SEED,
  defaultEvalSuiteCliDeps,
  type EvalSuiteCliDeps,
  evalDigestSection,
  evalStatusFacet,
  formatEvalStatusLine,
  parseSuiteRunArgs,
  runEvalSuiteCli,
} from '../commands/eval-suite';

const SUITE = 'engineer';
const HOUR = 3_600_000;
const NOW = 1_000 * HOUR;

let root: string;
let store: SQLiteEvalStore;

const config: EthosConfig = {
  provider: 'anthropic',
  model: 'model-a',
  apiKey: 'k',
  personality: 'engineer',
  evalSuite: { suites: [SUITE], maxConcurrency: 8, nightly: { budgetUsd: 5 } },
};

function tasks(n: number, failing: number): Record<string, AttemptOutcome[]> {
  const out: Record<string, AttemptOutcome[]> = {};
  for (let i = 0; i < n; i++) out[`engineer/a/t${i}`] = [i < failing ? 'fail' : 'pass'];
  return out;
}

function score(
  suiteId: string,
  outcomes: Record<string, AttemptOutcome[]>,
  status: 'valid' | 'invalid',
): SuiteScore {
  const ids = Object.keys(outcomes);
  const pass1 = ids.filter((id) => outcomes[id]?.every((o) => o === 'pass')).length / ids.length;
  return {
    suiteId,
    split: 'all',
    fingerprintKey: `key-${suiteId}`,
    status,
    tasks: ids.length,
    attempts: ids.length,
    pass1,
    ci95: [Math.max(0, pass1 - 0.1), Math.min(1, pass1 + 0.1)],
    costMedianUsd: 0,
    costPerPassUsd: null,
    latencyP50Ms: 0,
    latencyP90Ms: 0,
    tokensMedian: 0,
    flakyTasks: 0,
    flakyTaskIds: [],
  };
}

/** Records one finished run as `runEvalSuite` would (start, attempts, finish with summary). */
function seedRun(opts: {
  runId: string;
  trigger: RunSpec['trigger'];
  startedAt: number;
  outcomes: Record<string, AttemptOutcome[]>;
  status?: 'valid' | 'invalid';
  model?: string;
}): RunSummary {
  const status = opts.status ?? 'valid';
  const planned = Object.values(opts.outcomes).flat().length;
  store.startRun({
    runId: opts.runId,
    trigger: opts.trigger,
    plannedAttempts: planned,
    budgetUsd: 10,
    startedAt: opts.startedAt,
    specJson: '{}',
    fingerprintJson: JSON.stringify({
      suites: { [SUITE]: { model: opts.model ?? 'model-a', provider: 'anthropic' } },
    }),
    fingerprintKey: `run-key-${opts.runId}`,
  });
  let n = 0;
  for (const [taskId, outs] of Object.entries(opts.outcomes)) {
    outs.forEach((outcome, i) => {
      n += 1;
      store.recordAttempt({
        attemptId: `${opts.runId}--${n}`,
        runId: opts.runId,
        suiteId: SUITE,
        taskId,
        split: 'train',
        attempt: i + 1,
        outcome,
        score: outcome === 'pass' ? 1 : 0,
        inputTokens: 0,
        outputTokens: 0,
        costUsd: 0,
        graderCostUsd: 0,
        latencyMs: 0,
        toolCalls: 0,
        infraRetries: 0,
        escalations: 0,
        seed: 0,
        checkerDetail: '',
        createdAt: opts.startedAt,
      });
    });
  }
  const summary: RunSummary = {
    runId: opts.runId,
    status: status === 'valid' ? 'completed' : 'invalid',
    fingerprintKey: `run-key-${opts.runId}`,
    perSuite: [score(SUITE, opts.outcomes, status)],
    spentUsd: 0.5,
    infraErrorRate: status === 'valid' ? 0 : 0.2,
  };
  store.finishRun(opts.runId, {
    status: summary.status === 'completed' ? 'completed' : 'invalid',
    spentUsd: 0.5,
    graderCostUsd: 0,
    completedAttempts: planned,
    infraErrorRate: summary.infraErrorRate,
    finishedAt: opts.startedAt + 1,
    summaryJson: JSON.stringify(summary),
  });
  return summary;
}

interface Harness {
  deps: EvalSuiteCliDeps;
  out: string[];
  specs: RunSpec[];
  versions: string[];
}

function harness(
  onRun: (spec: RunSpec) => RunSummary = () =>
    seedRun({ runId: 'cli1', trigger: 'cli', startedAt: NOW, outcomes: tasks(10, 0) }),
  opts: { noDb?: boolean } = {},
): Harness {
  const out: string[] = [];
  const specs: RunSpec[] = [];
  const versions: string[] = [];
  return {
    out,
    specs,
    versions,
    deps: {
      runEvalSuite: async (_config, spec, runDeps) => {
        specs.push(spec);
        versions.push(runDeps.ethosVersion);
        return onRun(spec);
      },
      openReader: async () => (opts.noDb ? null : { ...readerOf(store), close: () => {} }),
      listSuites: async () => [
        {
          suiteId: 'engineer',
          source: 'builtin',
          personality: 'engineer',
          version: '1',
          tasks: { train: 12, heldout: 4 },
          personalityInstalled: true,
        },
        {
          suiteId: 'coach',
          source: 'builtin',
          personality: 'coach',
          version: '1',
          tasks: { train: 5, heldout: 2 },
          personalityInstalled: false,
        },
      ],
      ethosVersion: () => '7.7.7',
      write: (text) => {
        out.push(text);
      },
      now: () => NOW + 3 * HOUR,
    },
  };
}

/** The store's own methods, bound (the CLI closes what it opens; the test keeps it open). */
function readerOf(s: SQLiteEvalStore) {
  return {
    run: s.run.bind(s),
    attempts: s.attempts.bind(s),
    recentRuns: s.recentRuns.bind(s),
    latestRun: s.latestRun.bind(s),
    taskStatus: s.taskStatus.bind(s),
    taskStatusesForSuite: s.taskStatusesForSuite.bind(s),
    alerts: s.alerts.bind(s),
    latestAlert: s.latestAlert.bind(s),
  };
}

function alertCount(): number {
  const row = store.db.prepare('SELECT COUNT(*) AS n FROM eval_alerts').get();
  return typeof row === 'object' && row !== null && 'n' in row ? Number(row.n) : -1;
}

function statusCount(): number {
  const row = store.db.prepare('SELECT COUNT(*) AS n FROM eval_task_status').get();
  return typeof row === 'object' && row !== null && 'n' in row ? Number(row.n) : -1;
}

function json(h: Harness): Record<string, unknown> {
  return JSON.parse(h.out.join(''));
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'eval-suite-cli-'));
  store = new SQLiteEvalStore(evalsDbPath(root));
});

afterEach(() => {
  store.close();
  rmSync(root, { recursive: true, force: true });
});

describe('ethos eval suite run — arguments (D20)', () => {
  it('defaults: attempts 1, split all, nightly budget, concurrency min(4, max)', () => {
    expect(parseSuiteRunArgs([SUITE], config)).toEqual({
      suites: [SUITE],
      split: 'all',
      attempts: 1,
      budgetUsd: 5,
      concurrency: 4,
      trigger: 'cli',
    });
    expect(
      parseSuiteRunArgs([SUITE], { ...config, evalSuite: { maxConcurrency: 2 } }).concurrency,
    ).toBe(2);
  });

  it('parses every flag; --sample uses the fixed printed seed; all = the configured suites', () => {
    const spec = parseSuiteRunArgs(
      [
        'all',
        '--split',
        'heldout',
        '--sample',
        '6',
        '--attempts',
        '3',
        '--budget',
        '2.5',
        '--concurrency',
        '2',
        '--model',
        'm-x',
        '--tier',
        'deep',
      ],
      config,
    );
    expect(spec).toEqual({
      suites: [SUITE],
      split: 'heldout',
      sample: { perPersonality: 6, seed: CLI_SAMPLE_SEED },
      attempts: 3,
      budgetUsd: 2.5,
      concurrency: 2,
      modelOverride: 'm-x',
      tierOverride: 'deep',
      trigger: 'cli',
    });
  });

  for (const bad of [
    ['--evolve'],
    ['--frobnicate'],
    ['--split', 'test'],
    ['--tier', 'medium'],
    ['--attempts', '0'],
    ['--sample', 'x'],
    ['--budget', '-1'],
    ['--concurrency'],
  ]) {
    it(`refuses ${bad.join(' ')} with an EthosError`, () => {
      expect(() => parseSuiteRunArgs([SUITE, ...bad], config)).toThrow(EthosError);
    });
  }

  it('refuses a run with no suite', () => {
    expect(() => parseSuiteRunArgs([], config)).toThrow(EthosError);
  });
});

describe('ethos eval suite run — exit codes and U14', () => {
  it('passes trigger cli and ethosVersion from buildVersionInfo, --keep-homes through', async () => {
    const h = harness();
    await runEvalSuiteCli(['suite', 'run', SUITE, '--keep-homes'], config, {
      json: true,
      deps: h.deps,
    });
    expect(h.specs[0]?.trigger).toBe('cli');
    expect(h.versions).toEqual(['7.7.7']);
  });

  it('no weekly baseline: exit 0, says so', async () => {
    const h = harness();
    const code = await runEvalSuiteCli(['suite', 'run', SUITE], config, {
      json: false,
      deps: h.deps,
    });
    expect(code).toBe(0);
    expect(h.out.join('')).toContain('no weekly baseline yet');
  });

  it('a would-be alert exits 1, prints the comparison, and writes no alert row or status', async () => {
    seedRun({ runId: 'w1', trigger: 'weekly', startedAt: NOW - HOUR, outcomes: tasks(40, 15) });
    const h = harness(() =>
      seedRun({
        runId: 'cli1',
        trigger: 'cli',
        startedAt: NOW,
        outcomes: tasks(40, 19),
        model: 'model-b',
      }),
    );
    const code = await runEvalSuiteCli(['suite', 'run', SUITE], config, {
      json: false,
      deps: h.deps,
    });
    expect(code).toBe(1);
    const text = h.out.join('');
    expect(text).toContain('vs weekly baseline: 62.5% → 52.5% on 40 shared tasks');
    expect(text).toMatch(/Δ −10\.0 pts \[[^\]]+\] {2}→ would alert \(hard\)/);
    expect(alertCount()).toBe(0);
    expect(statusCount()).toBe(0);
  });

  it('no regression: exit 0', async () => {
    seedRun({ runId: 'w1', trigger: 'weekly', startedAt: NOW - HOUR, outcomes: tasks(10, 0) });
    const h = harness();
    const code = await runEvalSuiteCli(['suite', 'run', SUITE], config, {
      json: false,
      deps: h.deps,
    });
    expect(code).toBe(0);
    expect(h.out.join('')).toContain('→ no regression');
  });

  it('an invalid run exits 2, ahead of a would-be alert', async () => {
    seedRun({ runId: 'w1', trigger: 'weekly', startedAt: NOW - HOUR, outcomes: tasks(10, 0) });
    const h = harness(() =>
      seedRun({
        runId: 'cli1',
        trigger: 'cli',
        startedAt: NOW,
        outcomes: tasks(10, 10),
        status: 'invalid',
      }),
    );
    expect(
      await runEvalSuiteCli(['suite', 'run', SUITE], config, { json: true, deps: h.deps }),
    ).toBe(2);
  });

  it('a config error (unknown flag) throws an EthosError before any run', async () => {
    const h = harness();
    await expect(
      runEvalSuiteCli(['suite', 'run', SUITE, '--evolve'], config, { json: true, deps: h.deps }),
    ).rejects.toBeInstanceOf(EthosError);
    expect(h.specs).toEqual([]);
  });

  it('--split heldout is accepted and passed through', async () => {
    const h = harness();
    const code = await runEvalSuiteCli(['suite', 'run', SUITE, '--split', 'heldout'], config, {
      json: true,
      deps: h.deps,
    });
    expect(code).toBe(0);
    expect(h.specs[0]?.split).toBe('heldout');
  });

  it('--json document keys', async () => {
    seedRun({ runId: 'w1', trigger: 'weekly', startedAt: NOW - HOUR, outcomes: tasks(40, 15) });
    const h = harness(() =>
      seedRun({ runId: 'cli1', trigger: 'cli', startedAt: NOW, outcomes: tasks(40, 19) }),
    );
    const code = await runEvalSuiteCli(['suite', 'run', SUITE, '--sample', '5'], config, {
      json: true,
      deps: h.deps,
    });
    const doc = json(h);
    expect(Object.keys(doc).sort()).toEqual(
      [
        'comparison',
        'exitCode',
        'infraErrorRate',
        'mode',
        'ok',
        'perSuite',
        'runId',
        'sampleSeed',
        'spentUsd',
        'status',
        'wouldAlert',
      ].sort(),
    );
    expect(doc).toMatchObject({
      ok: true,
      mode: 'suite-run',
      runId: 'cli1',
      sampleSeed: CLI_SAMPLE_SEED,
      wouldAlert: true,
      exitCode: 1,
    });
    expect(code).toBe(1);
    const [cmp] = doc.comparison as Array<Record<string, unknown>>;
    expect(Object.keys(cmp ?? {}).sort()).toEqual(
      ['baselineRunId', 'changed', 'paired', 'severity', 'suiteId'].sort(),
    );
    expect(cmp).toMatchObject({ suiteId: SUITE, baselineRunId: 'w1', severity: 'hard' });
  });
});

describe('ethos eval suite list', () => {
  it('--json lists each suite with personality, split counts and install state', async () => {
    const h = harness();
    expect(await runEvalSuiteCli(['suite', 'list'], config, { json: true, deps: h.deps })).toBe(0);
    const doc = json(h);
    expect(Object.keys(doc).sort()).toEqual(['mode', 'ok', 'suites']);
    expect(doc.mode).toBe('suite-list');
    expect((doc.suites as unknown[]).length).toBe(2);
  });

  it('text names the uninstalled personality', async () => {
    const h = harness();
    await runEvalSuiteCli(['suite', 'list'], config, { json: false, deps: h.deps });
    const text = h.out.join('');
    expect(text).toMatch(/engineer\s+engineer\s+12 train · 4 held-out\s+installed/);
    expect(text).toMatch(/coach\s+coach\s+5 train · 2 held-out\s+not installed/);
  });

  it('an unknown subcommand or flag is an EthosError', async () => {
    const h = harness();
    await expect(
      runEvalSuiteCli(['suite', 'frob'], config, { json: true, deps: h.deps }),
    ).rejects.toBeInstanceOf(EthosError);
    await expect(
      runEvalSuiteCli(['suite', 'list', '--all'], config, { json: true, deps: h.deps }),
    ).rejects.toBeInstanceOf(EthosError);
  });
});

describe('ethos eval trend', () => {
  it('--json lists the newest N valid runs and the latest alert', async () => {
    seedRun({ runId: 'w1', trigger: 'weekly', startedAt: NOW - 3 * HOUR, outcomes: tasks(10, 0) });
    seedRun({
      runId: 'bad',
      trigger: 'nightly',
      startedAt: NOW - 2 * HOUR,
      outcomes: tasks(10, 0),
      status: 'invalid',
    });
    seedRun({ runId: 'n1', trigger: 'nightly', startedAt: NOW - HOUR, outcomes: tasks(10, 2) });
    seedRun({ runId: 'n2', trigger: 'nightly', startedAt: NOW, outcomes: tasks(10, 1) });
    const h = harness();
    const code = await runEvalSuiteCli(['trend', SUITE, '--last', '2'], config, {
      json: true,
      deps: h.deps,
    });
    expect(code).toBe(0);
    const doc = json(h);
    expect(Object.keys(doc).sort()).toEqual([
      'latestAlert',
      'mode',
      'ok',
      'runs',
      'suiteId',
      'taskCounts',
    ]);
    const runs = doc.runs as Array<Record<string, unknown>>;
    expect(runs.map((r) => r.runId)).toEqual(['n2', 'n1']);
    expect(Object.keys(runs[0] ?? {}).sort()).toEqual(
      [
        'alert',
        'changed',
        'ci95',
        'fingerprintKey',
        'flakyTasks',
        'pass1',
        'runId',
        'startedAt',
        'status',
        'tasks',
        'trigger',
      ].sort(),
    );
    expect(runs[0]).toMatchObject({ pass1: 0.9, tasks: 10, flakyTasks: 0, status: 'completed' });
    expect(runs[0]).toMatchObject({ changed: [], alert: null });
    expect(doc.latestAlert).toBeNull();
    expect(doc.taskCounts).toEqual({ flaky: 0, saturated: 0, retired: 0 });
  });

  it('text: one row per run; no runs says so; a bad --last errors', async () => {
    seedRun({ runId: 'n1', trigger: 'nightly', startedAt: NOW, outcomes: tasks(10, 2) });
    const h = harness();
    await runEvalSuiteCli(['trend', SUITE], config, { json: false, deps: h.deps });
    expect(h.out.join('')).toMatch(/n1\s+nightly\s+80\.0%/);
    const empty = harness(undefined, { noDb: true });
    await runEvalSuiteCli(['trend', SUITE], config, { json: false, deps: empty.deps });
    expect(empty.out.join('')).toContain('no valid runs');
    await expect(
      runEvalSuiteCli(['trend', SUITE, '--last', '0'], config, { json: true, deps: h.deps }),
    ).rejects.toBeInstanceOf(EthosError);
  });

  it('text names the fingerprint fields that changed (the same `changed` the web marks)', async () => {
    seedRun({ runId: 'n1', trigger: 'nightly', startedAt: NOW - HOUR, outcomes: tasks(10, 2) });
    seedRun({
      runId: 'n2',
      trigger: 'nightly',
      startedAt: NOW,
      outcomes: tasks(10, 2),
      model: 'model-b',
    });
    const h = harness();
    await runEvalSuiteCli(['trend', SUITE], config, { json: false, deps: h.deps });
    expect(h.out.join('')).toMatch(/n2 .*\* changed: model/);
  });
});

describe('ethos eval compare', () => {
  it('--json gives the per-suite paired diff and the changed fields', async () => {
    seedRun({ runId: 'a', trigger: 'weekly', startedAt: NOW - HOUR, outcomes: tasks(10, 0) });
    seedRun({
      runId: 'b',
      trigger: 'cli',
      startedAt: NOW,
      outcomes: tasks(10, 3),
      model: 'model-b',
    });
    const h = harness();
    expect(await runEvalSuiteCli(['compare', 'a', 'b'], config, { json: true, deps: h.deps })).toBe(
      0,
    );
    const doc = json(h);
    expect(Object.keys(doc).sort()).toEqual(['mode', 'ok', 'runA', 'runB', 'suites']);
    const [suite] = doc.suites as Array<Record<string, unknown>>;
    expect(Object.keys(suite ?? {}).sort()).toEqual(['changed', 'paired', 'suiteId']);
    expect(suite).toMatchObject({ suiteId: SUITE, changed: ['model'] });
    expect(alertCount()).toBe(0);
  });

  it('text shows before → now and the delta; an unknown run is an EthosError', async () => {
    seedRun({ runId: 'a', trigger: 'weekly', startedAt: NOW - HOUR, outcomes: tasks(10, 0) });
    seedRun({ runId: 'b', trigger: 'cli', startedAt: NOW, outcomes: tasks(10, 3) });
    const h = harness();
    await runEvalSuiteCli(['compare', 'a', 'b'], config, { json: false, deps: h.deps });
    expect(h.out.join('')).toContain('100.0% → 70.0% on 10 shared tasks');
    await expect(
      runEvalSuiteCli(['compare', 'a', 'zzz'], config, { json: true, deps: h.deps }),
    ).rejects.toBeInstanceOf(EthosError);
    await expect(
      runEvalSuiteCli(['compare', 'a'], config, { json: true, deps: h.deps }),
    ).rejects.toBeInstanceOf(EthosError);
  });
});

describe('Eval line in ethos status and the weekly digest (D16)', () => {
  it('absent: no facet; status prints the dim "no runs yet" line; digest says so', async () => {
    const h = harness(undefined, { noDb: true });
    const facet = await evalStatusFacet(config, h.deps);
    expect(facet).toBeNull();
    expect(formatEvalStatusLine(facet)).toBe('no runs yet');
    expect(evalDigestSection(facet)).toBe('## Eval\n\nNo eval runs yet.\n');
  });

  it('present: the latest valid run with pass@1, CI and age', async () => {
    seedRun({ runId: 'n1', trigger: 'nightly', startedAt: NOW, outcomes: tasks(10, 2) });
    const facet = await evalStatusFacet(config, harness().deps);
    expect(facet).toMatchObject({
      suiteId: SUITE,
      runId: 'n1',
      trigger: 'nightly',
      pass1: 0.8,
      ageMs: 3 * HOUR,
      alert: null,
    });
    expect(formatEvalStatusLine(facet)).toBe(
      'engineer pass@1 80.0% (95% CI 70.0–90.0%) · nightly 3h ago',
    );
    expect(evalDigestSection(facet)).toBe(
      '## Eval\n\nengineer pass@1 80.0% (95% CI 70.0–90.0%) · nightly 3h ago\n',
    );
  });

  it('a run stamped after now reads as age 0, as the web overview clamps it (runAgeMs)', async () => {
    seedRun({
      runId: 'n1',
      trigger: 'nightly',
      startedAt: NOW + 10 * HOUR,
      outcomes: tasks(10, 2),
    });
    const facet = await evalStatusFacet(config, harness().deps);
    expect(facet?.ageMs).toBe(0);
  });

  it('present with the alert the latest scheduled run raised', async () => {
    seedRun({ runId: 'w1', trigger: 'weekly', startedAt: NOW - HOUR, outcomes: tasks(10, 0) });
    seedRun({ runId: 'n1', trigger: 'nightly', startedAt: NOW, outcomes: tasks(10, 2) });
    // The alert row is analyzeRun's, written as the nightly job writes it.
    const { analyzeRun } = await import('@ethosagent/eval-harness');
    analyzeRun('n1', { store, now: () => NOW });
    const facet = await evalStatusFacet(config, harness().deps);
    expect(facet?.alert).toMatchObject({ severity: 'hard', runId: 'n1', baselineRunId: 'w1' });
    expect(formatEvalStatusLine(facet)).toBe(
      'engineer pass@1 80.0% (95% CI 70.0–90.0%) · nightly 3h ago · hard alert −20.0 pts vs w1',
    );
  });
});

describe('fix round 1 — U17 to U20', () => {
  it('U17: --keep-homes on a split that is not train notes that held-out homes are deleted', async () => {
    const err = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    try {
      const h = harness();
      await runEvalSuiteCli(['suite', 'run', SUITE, '--keep-homes'], config, {
        json: true,
        deps: h.deps,
      });
      const notes = err.mock.calls.map((c) => String(c[0])).join('');
      expect(notes).toContain('held-out homes are still deleted (D8)');
      err.mockClear();
      await runEvalSuiteCli(['suite', 'run', SUITE, '--keep-homes', '--split', 'train'], config, {
        json: true,
        deps: h.deps,
      });
      expect(err.mock.calls.map((c) => String(c[0])).join('')).not.toContain('held-out homes');
    } finally {
      err.mockRestore();
    }
  });

  it('U18: a newer cli run does not become the status headline', async () => {
    seedRun({ runId: 'n1', trigger: 'nightly', startedAt: NOW - HOUR, outcomes: tasks(10, 2) });
    seedRun({ runId: 'adhoc', trigger: 'cli', startedAt: NOW, outcomes: tasks(10, 0) });
    const facet = await evalStatusFacet(config, harness().deps);
    expect(facet).toMatchObject({ runId: 'n1', trigger: 'nightly', pass1: 0.8 });
  });

  it('U18: only cli runs gives no headline', async () => {
    seedRun({ runId: 'adhoc', trigger: 'cli', startedAt: NOW, outcomes: tasks(10, 0) });
    expect(await evalStatusFacet(config, harness().deps)).toBeNull();
  });

  it('U19: all mixed with named suites is refused; RUN_USAGE says what all means', () => {
    let caught: unknown;
    try {
      parseSuiteRunArgs(['all', 'reviewer'], config);
    } catch (e) {
      caught = e;
    }
    expect(caught).toBeInstanceOf(EthosError);
    expect(caught).toMatchObject({
      cause: expect.stringContaining('mixing all with named suites'),
      action: expect.stringContaining('pass either all or suite names'),
    });
    try {
      parseSuiteRunArgs([], config);
    } catch (e) {
      expect(e).toMatchObject({ action: expect.stringContaining('all = evalSuite.suites') });
    }
  });

  it('U20: ok is false for an invalid run (exit 2), true on a would-be alert (exit 1)', async () => {
    seedRun({ runId: 'w1', trigger: 'weekly', startedAt: NOW - HOUR, outcomes: tasks(40, 15) });
    const alerting = harness(() =>
      seedRun({ runId: 'cli1', trigger: 'cli', startedAt: NOW, outcomes: tasks(40, 19) }),
    );
    await runEvalSuiteCli(['suite', 'run', SUITE], config, { json: true, deps: alerting.deps });
    expect(json(alerting)).toMatchObject({ ok: true, exitCode: 1, wouldAlert: true });
    const invalid = harness(() =>
      seedRun({
        runId: 'cli2',
        trigger: 'cli',
        startedAt: NOW,
        outcomes: tasks(10, 10),
        status: 'invalid',
      }),
    );
    await runEvalSuiteCli(['suite', 'run', SUITE], config, { json: true, deps: invalid.deps });
    expect(json(invalid)).toMatchObject({ ok: false, exitCode: 2 });
  });
});

describe('openDefaultReader (the real one)', () => {
  const saved = process.env.ETHOS_STATE_DIR;
  let state: string;
  beforeEach(() => {
    state = mkdtempSync(join(tmpdir(), 'eval-reader-'));
    process.env.ETHOS_STATE_DIR = state;
  });
  afterEach(() => {
    if (saved === undefined) delete process.env.ETHOS_STATE_DIR;
    else process.env.ETHOS_STATE_DIR = saved;
    rmSync(state, { recursive: true, force: true });
  });

  it('returns null and creates nothing when evals.db is absent', async () => {
    expect(await defaultEvalSuiteCliDeps.openReader()).toBeNull();
    expect(readdirSync(state)).toEqual([]);
  });

  it('reads an existing evals.db without waiting on a writer that holds the lock', async () => {
    new SQLiteEvalStore(evalsDbPath(state)).close();
    const writer = new Database(evalsDbPath(state));
    writer.exec('BEGIN IMMEDIATE');
    writer.exec(
      "INSERT INTO eval_task_status (task_id, status, reason, since, updated_at) VALUES ('x', 'active', 'r', 1, 1)",
    );
    try {
      const started = Date.now();
      const reader = await defaultEvalSuiteCliDeps.openReader();
      expect(reader?.latestRun(SUITE, { status: 'valid' })).toBeNull();
      reader?.close();
      // busy_timeout is 5 s; a reader that needed the write lock would wait it out or throw.
      expect(Date.now() - started).toBeLessThan(1_000);
    } finally {
      writer.exec('COMMIT');
      writer.close();
    }
  });
});
