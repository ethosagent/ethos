// plan 02 F5 (D20, U14): `ethos eval suite list|run`, `eval trend`, `eval
// compare`, and the Eval line of `ethos status` and the weekly digest. Driven
// with a stub `runEvalSuite` (no Docker, no provider) over a real `evals.db`
// in a temp dir, so "writes no alert row" is checked against the real table.

import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from '@ethosagent/sqlite';
import { EthosError } from '@ethosagent/types';
import { evalsDbPath, SQLiteEvalStore } from '@ethosagent/wiring';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  defaultEvalSuiteCliDeps,
  evalDigestSection,
  evalStatusFacet,
  formatEvalStatusLine,
  parseSuiteRunArgs,
  runEvalSuiteCli,
} from '../commands/eval-suite';
import {
  config,
  fixtureAfterEach,
  fixtureBeforeEach,
  HOUR,
  harness,
  json,
  NOW,
  SUITE,
  seedRun,
  store,
  tasks,
} from './eval-suite-cli-fixtures';

beforeEach(fixtureBeforeEach);
afterEach(fixtureAfterEach);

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
