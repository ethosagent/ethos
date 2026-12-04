import { existsSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { EvalAttemptRow, EvalRunRow } from '@ethosagent/eval-store';
import { type AttemptRow, SQLiteEvalStore } from '@ethosagent/eval-store';
import type { EthosError } from '@ethosagent/types';
import { describe, expect, it } from 'vitest';
import { type EvalReportReader, parseEvalReportArgs, runEvalReport } from '../eval-report';

function fullFingerprint(): string {
  return JSON.stringify({
    suites: {
      engineer: {
        ethosVersion: '1.0.0-test',
        provider: 'anthropic',
        model: 'claude-test',
        personalityId: 'engineer',
        personalityHash: 'phash',
        toolsetHash: 'thash',
        suiteVersion: '2026-01',
        taskSetHash: 'tshash',
        temperature: 0,
        seedPolicy: 'runSeed',
        images: { 'eval-node24': `docker.io/ethosagent/eval-node24@sha256:${'b'.repeat(64)}` },
        adapterVersion: 'swebench-adapter@1',
        datasetRevision: 'verified-500',
      },
    },
  });
}

function attemptRow(overrides: Partial<AttemptRow> = {}): AttemptRow {
  return {
    attemptId: 'att-1',
    runId: 'run-pub',
    suiteId: 'engineer',
    taskId: 'engineer/a/one',
    split: 'train',
    attempt: 1,
    outcome: 'pass',
    score: 1,
    inputTokens: 1,
    outputTokens: 1,
    costUsd: 0.01,
    graderCostUsd: 0,
    latencyMs: 1,
    toolCalls: 0,
    infraRetries: 0,
    escalations: 0,
    seed: 1,
    checkerDetail: 'ok',
    createdAt: 1,
    ...overrides,
  };
}

function seedPublishableRun(store: SQLiteEvalStore): void {
  store.startRun({
    runId: 'run-pub',
    trigger: 'cli',
    plannedAttempts: 2,
    budgetUsd: 3,
    startedAt: 1000,
    specJson: JSON.stringify({ taskIds: ['engineer/a/one', 'engineer/a/two'] }),
    fingerprintJson: fullFingerprint(),
  });
  store.recordAttempt(attemptRow({ attemptId: 'a1', taskId: 'engineer/a/one' }));
  store.recordAttempt(
    attemptRow({ attemptId: 'a2', taskId: 'engineer/a/two', outcome: 'fail', score: 0 }),
  );
  store.finishRun('run-pub', {
    status: 'completed',
    spentUsd: 0.1,
    graderCostUsd: 0,
    completedAttempts: 2,
    infraErrorRate: 0,
    finishedAt: 1001,
  });
}

class MemoryEvalReportReader implements EvalReportReader {
  readonly store: SQLiteEvalStore;

  constructor() {
    this.store = new SQLiteEvalStore(':memory:');
    seedPublishableRun(this.store);
  }

  run(runId: string): EvalRunRow | null {
    return this.store.run(runId);
  }

  attempts(runId: string): EvalAttemptRow[] {
    return this.store.attempts(runId);
  }

  close(): void {
    this.store.close();
  }
}

describe('ethos eval report --publishable', () => {
  it('emits D12 fields as JSON', async () => {
    const reader = new MemoryEvalReportReader();
    const chunks: string[] = [];
    const prev = process.stdout.write.bind(process.stdout);
    process.stdout.write = (chunk: string | Uint8Array) => {
      chunks.push(typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8'));
      return true;
    };
    try {
      await runEvalReport(['run-pub', '--publishable', '--json'], { json: true, reader });
    } finally {
      process.stdout.write = prev;
      reader.close();
    }
    const doc = JSON.parse(chunks.join(''));
    expect(doc).toMatchObject({
      ok: true,
      mode: 'publishable',
      runId: 'run-pub',
      suiteId: 'engineer',
      adapterVersion: 'swebench-adapter@1',
      datasetRevision: 'verified-500',
      model: 'claude-test',
      provider: 'anthropic',
      ethosVersion: '1.0.0-test',
      attempts: 2,
      pass1: 0.5,
      infraErrorRate: 0,
    });
    expect(doc.ci95).toHaveLength(2);
  });

  it('raises FILE_NOT_FOUND for a missing run', async () => {
    const reader = new MemoryEvalReportReader();
    try {
      await expect(
        runEvalReport(['missing-run', '--publishable', '--json'], { json: true, reader }),
      ).rejects.toMatchObject({
        code: 'FILE_NOT_FOUND',
      } satisfies Partial<EthosError>);
    } finally {
      reader.close();
    }
  });

  it('reports run-not-found without creating the evals dir when evals.db is absent', async () => {
    const root = mkdtempSync(join(tmpdir(), 'eval-report-'));
    const dbPath = join(root, 'evals', 'evals.db');
    await expect(
      runEvalReport(['r', '--publishable', '--json'], { json: true, dbPath }),
    ).rejects.toMatchObject({ code: 'FILE_NOT_FOUND' } satisfies Partial<EthosError>);
    expect(existsSync(join(root, 'evals'))).toBe(false);
  });
});

describe('ethos eval report --suite', () => {
  it('parses the suite id', () => {
    expect(parseEvalReportArgs(['run-pub', '--publishable', '--suite', 'engineer'])).toEqual({
      runId: 'run-pub',
      publishable: true,
      suiteId: 'engineer',
    });
  });

  it('refuses a suite the run did not cover', async () => {
    const reader = new MemoryEvalReportReader();
    try {
      await expect(
        runEvalReport(['run-pub', '--publishable', '--suite', 'nope'], { json: true, reader }),
      ).rejects.toMatchObject({ cause: 'run has no suite "nope"' });
    } finally {
      reader.close();
    }
  });
});
