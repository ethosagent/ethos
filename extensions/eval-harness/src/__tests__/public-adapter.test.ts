import type { Storage } from '@ethosagent/types';
import { describe, expect, it } from 'vitest';
import type { PublicSuiteAdapter } from '../adapters/types';
import { learningTasks, trainingRows } from '../learning-export';
import type { LoadedBank, LoadedTask } from '../suite/loader';
import type { EvalTask, SuiteManifest } from '../suite/schema';
import { splitOf } from '../suite/split';
import { StubStorage } from './stub-storage';

const DIGEST = `ghcr.io/ethos/eval@sha256:${'b'.repeat(64)}`;

function baseManifest(): EvalTask {
  return {
    schemaVersion: 1,
    id: 'engineer/bugfix/sample',
    personality: 'engineer',
    category: 'bugfix',
    difficulty: 'easy',
    input: { prompt: 'do work' },
    env: {
      image: DIGEST,
      network: 'none',
      memoryMb: 256,
      cpu: 1,
      timeoutSec: 60,
    },
    checker: { kind: 'answer', run: '{"match":"exact","expected":"ok"}' },
    budget: { maxCostUsd: 0.1, maxToolCalls: 10 },
    source: { kind: 'authored' },
  };
}

function loadedTask(manifest: EvalTask, split: 'train' | 'heldout'): LoadedTask {
  return {
    manifest,
    dir: `suites/demo/tasks/${manifest.id.split('/')[2]}`,
    split,
    hasChecker: true,
    hasSolution: false,
    taskYaml: '',
  };
}

function bankWith(...tasks: LoadedTask[]): LoadedBank {
  const manifest: SuiteManifest = {
    id: 'demo',
    personality: 'engineer',
    version: '1',
    categories: ['bugfix'],
    network: 'none',
    defaults: {
      timeoutSec: 60,
      image: DIGEST,
      budget: { maxCostUsd: 0.1, maxToolCalls: 10 },
    },
  };
  return { suites: [{ manifest, tasks }], errors: [] };
}

function trainTaskId(): string {
  for (let i = 0; i < 500; i++) {
    const id = `engineer/bugfix/train-${i}`;
    if (splitOf(id) === 'train') {
      return id;
    }
  }
  throw new Error('no train id found');
}

function heldoutTaskId(): string {
  for (let i = 0; i < 500; i++) {
    const id = `engineer/bugfix/held-${i}`;
    if (splitOf(id) === 'heldout') {
      return id;
    }
  }
  throw new Error('no heldout id found');
}

function taskWithId(id: string, overrides: Partial<EvalTask> = {}): EvalTask {
  const category = id.split('/')[1] ?? 'bugfix';
  return {
    ...baseManifest(),
    id,
    category,
    ...overrides,
  };
}

describe('PublicSuiteAdapter / learningTasks', () => {
  it('excludes public tasks even when splitOf is train', async () => {
    const trainId = trainTaskId();
    expect(splitOf(trainId)).toBe('train');

    const publicManifest = taskWithId(trainId, { source: { kind: 'public' } });
    const adapter: PublicSuiteAdapter = {
      id: 'fake',
      revision: '0',
      materialize: async (_storage: Storage, _cacheDir: string) =>
        bankWith(loadedTask(publicManifest, 'train')),
    };

    const bank = await adapter.materialize(new StubStorage(), '/cache', {});
    expect(learningTasks(bank, 'engineer')).toEqual([]);
  });

  it('keeps train answer tasks and drops command and held-out', () => {
    const trainId = trainTaskId();
    const heldId = heldoutTaskId();

    const answer = loadedTask(
      taskWithId(trainId, { checker: { kind: 'answer', run: '{}' } }),
      'train',
    );
    const command = loadedTask(
      taskWithId('engineer/bugfix/cmd-train', {
        checker: { kind: 'command', run: 'true' },
      }),
      'train',
    );
    const heldAnswer = loadedTask(
      taskWithId(heldId, { checker: { kind: 'answer', run: '{}' } }),
      'heldout',
    );

    const bank = bankWith(answer, command, heldAnswer);
    const ids = learningTasks(bank, 'engineer').map((t) => t.manifest.id);
    expect(ids).toEqual([trainId]);
  });
});

describe('trainingRows / exportTrainingRecords', () => {
  it('throws on public and held-out rows and keeps train non-public', () => {
    expect(() => trainingRows([{ taskId: 'a', split: 'train', source: 'public' }])).toThrow(
      /public/,
    );

    expect(() => trainingRows([{ taskId: 'h', split: 'heldout', source: 'public' }])).toThrow(
      /public/,
    );

    expect(() => trainingRows([{ taskId: 'c', split: 'unknown', source: 'bank' }])).toThrow(
      /unknown split/,
    );

    const kept = trainingRows([{ taskId: 'ok', split: 'train', source: 'bank' }]);
    expect(kept).toEqual([{ taskId: 'ok', split: 'train', source: 'bank' }]);
  });

  it('drops held-out rows from a mixed run and keeps train rows (D8.3)', () => {
    const kept = trainingRows([
      { taskId: 'tr', split: 'train', source: 'bank' },
      { taskId: 'ho', split: 'heldout', source: 'bank' },
    ]);
    expect(kept).toEqual([{ taskId: 'tr', split: 'train', source: 'bank' }]);
  });
});
