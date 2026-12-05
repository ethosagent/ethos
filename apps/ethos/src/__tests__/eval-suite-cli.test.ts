import { EthosError } from '@ethosagent/types';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { CLI_SAMPLE_SEED, parseSuiteRunArgs, runEvalSuiteCli } from '../commands/eval-suite';
import {
  alertCount,
  config,
  fixtureAfterEach,
  fixtureBeforeEach,
  HOUR,
  harness,
  json,
  NOW,
  SUITE,
  seedRun,
  statusCount,
  tasks,
} from './eval-suite-cli-fixtures';

beforeEach(fixtureBeforeEach);
afterEach(fixtureAfterEach);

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
