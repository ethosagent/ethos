import { EthosError } from '@ethosagent/types';
import { PUBLIC_ID_COLLISION_NOTE } from '@ethosagent/wiring';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { runEvalSuiteCli } from '../commands/eval-suite';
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
  tasks,
} from './eval-suite-cli-fixtures';

beforeEach(fixtureBeforeEach);
afterEach(fixtureAfterEach);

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

  it('text shows a public suite as public, and as not imported until it is', async () => {
    const h = harness();
    const pub = {
      suiteId: 'swebench-verified',
      source: 'public' as const,
      personality: null,
      version: null,
      tasks: { train: 0, heldout: 0 },
      personalityInstalled: false,
      loadError:
        'suite swebench-verified is not imported; run: ethos eval import swebench-verified',
      public: { imported: false, revision: 'r', instances: 0, importedAt: null },
    };
    const deps = { ...h.deps, listSuites: async () => [pub] };
    await runEvalSuiteCli(['suite', 'list'], config, { json: false, deps });
    expect(h.out.join('')).toMatch(
      /swebench-verified\s+-\s+0 train · 0 held-out\s+not imported\s+public/,
    );
  });

  it('text appends notes after the real state of an imported public suite', async () => {
    const h = harness();
    const pub = {
      suiteId: 'swebench-verified',
      source: 'public' as const,
      personality: 'engineer',
      version: '1',
      tasks: { train: 0, heldout: 5 },
      personalityInstalled: true,
      notes: [PUBLIC_ID_COLLISION_NOTE],
      public: { imported: true, revision: 'r', instances: 5, importedAt: 'x' },
    };
    const deps = { ...h.deps, listSuites: async () => [pub] };
    await runEvalSuiteCli(['suite', 'list'], config, { json: false, deps });
    const text = h.out.join('');
    expect(text).toMatch(/installed \(a user directory with this id is ignored/);
    expect(text).not.toContain('does not load');
  });

  it('text cuts a note longer than 80 characters to 80 and an ellipsis', async () => {
    const h = harness();
    const long = 'x'.repeat(81);
    const row = {
      suiteId: 's',
      source: 'user' as const,
      personality: 'engineer',
      version: '1',
      tasks: { train: 1, heldout: 1 },
      personalityInstalled: true,
      notes: [long, 'short'],
    };
    const deps = { ...h.deps, listSuites: async () => [row] };
    await runEvalSuiteCli(['suite', 'list'], config, { json: false, deps });
    const text = h.out.join('');
    expect(text).toContain(`(${'x'.repeat(80)}…; short)`);
    expect(text).not.toContain(long);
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
