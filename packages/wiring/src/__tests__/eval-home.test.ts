// D5 / D8.2 — an eval attempt owns its home: snapshot, fixture, seed memory,
// sessions.db, and markdown memory. Driven through the real composition root
// (`createEvalLoop` → `createAgentLoop`) with the operator's tree beside it.

import { createHash } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { ExecutionBackendConfig } from '@ethosagent/types';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { evalWiringConfig, prepareEvalHome, snapshotPersonality } from '../eval-suite';
import {
  fixtureAfterAll,
  fixtureBeforeAll,
  IMAGE,
  loadTask,
  operatorConfig,
  operatorDataDir,
  operatorStorage,
  outerHome,
  PERSONALITY,
  TASK_IMAGE,
} from './eval-home-fixtures';

vi.mock('@ethosagent/execution-docker', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@ethosagent/execution-docker')>();
  class RecordingDockerBackend extends actual.DockerExecutionBackend {
    readonly constructedWith: ExecutionBackendConfig;
    constructor(ctx: ConstructorParameters<typeof actual.DockerExecutionBackend>[0]) {
      super(ctx);
      this.constructedWith = ctx.config;
    }
  }
  return { ...actual, DockerExecutionBackend: RecordingDockerBackend };
});

beforeAll(fixtureBeforeAll);
afterAll(fixtureAfterAll);

describe('eval home (D5)', () => {
  it('holds snapshot, fixture, seed memory; not operator memory', async () => {
    const snap = await snapshotPersonality(operatorStorage, operatorDataDir, PERSONALITY);
    const fixtureDir = join(outerHome, 'fixture');
    const runDir = join(operatorDataDir, 'evals', 'homes', 'run-1');
    const home = await prepareEvalHome(operatorStorage, runDir, 'attempt-a', snap, fixtureDir, [
      'MEMORY.md',
    ]);
    try {
      expect(
        await operatorStorage.read(join(home.root, 'personalities', PERSONALITY, 'SOUL.md')),
      ).toBe('Eval fixture soul.\n');
      expect(await operatorStorage.read(join(home.root, 'workspace', 'hello.txt'))).toBe(
        'fixture-body\n',
      );
      expect(
        await operatorStorage.read(join(home.root, 'personalities', PERSONALITY, 'MEMORY.md')),
      ).toBe('SEED-FROM-FIXTURE\n');
      expect(
        await operatorStorage.read(join(home.root, 'personalities', PERSONALITY, 'MEMORY.md')),
      ).not.toContain('OPERATOR-MEMORY-NEVER-COPIED');
      expect(home.personalityHash).toBe(snap.hash);
    } finally {
      await home.dispose();
    }
  });

  it('personalityHash is stable and changes when SOUL.md changes', async () => {
    const first = await snapshotPersonality(operatorStorage, operatorDataDir, PERSONALITY);
    const second = await snapshotPersonality(operatorStorage, operatorDataDir, PERSONALITY);
    expect(second.hash).toBe(first.hash);

    const soulPath = join(operatorDataDir, 'personalities', PERSONALITY, 'SOUL.md');
    const before = await operatorStorage.read(soulPath);
    await operatorStorage.write(soulPath, `${before ?? ''}changed\n`);
    const third = await snapshotPersonality(operatorStorage, operatorDataDir, PERSONALITY);
    expect(third.hash).not.toBe(first.hash);

    const sorted = [...third.files.keys()].sort();
    const digest = createHash('sha256');
    for (const path of sorted) {
      digest.update(path);
      digest.update(third.files.get(path) ?? '');
    }
    expect(third.hash).toBe(digest.digest('hex'));
    await operatorStorage.write(soulPath, before ?? 'Eval fixture soul.\n');
  });

  it('copies fixture bytes including 0xff without UTF-8 mangling', async () => {
    const fixtureDir = join(outerHome, 'fixture-binary');
    mkdirSync(fixtureDir, { recursive: true });
    const blob = Buffer.from([0x41, 0xff, 0x42]);
    writeFileSync(join(fixtureDir, 'blob.bin'), blob);
    const snap = await snapshotPersonality(operatorStorage, operatorDataDir, PERSONALITY);
    const runDir = join(operatorDataDir, 'evals', 'homes', 'run-binary');
    const home = await prepareEvalHome(
      operatorStorage,
      runDir,
      'attempt-bin',
      snap,
      fixtureDir,
      [],
    );
    try {
      const roundTrip = await operatorStorage.readBytes(join(home.root, 'workspace', 'blob.bin'));
      expect(roundTrip).not.toBeNull();
      expect(roundTrip === null ? [] : [...roundTrip]).toEqual([...blob]);
    } finally {
      await home.dispose();
    }
  });

  it('refuses absolute seedMemory paths', async () => {
    const snap = await snapshotPersonality(operatorStorage, operatorDataDir, PERSONALITY);
    const fixtureDir = join(outerHome, 'fixture');
    await expect(
      prepareEvalHome(
        operatorStorage,
        join(operatorDataDir, 'evals', 'homes', 'bad-seed'),
        'a1',
        snap,
        fixtureDir,
        ['/MEMORY.md'],
      ),
    ).rejects.toThrow(/relative/);
  });

  it('refuses seedMemory paths with ..', async () => {
    const snap = await snapshotPersonality(operatorStorage, operatorDataDir, PERSONALITY);
    const fixtureDir = join(outerHome, 'fixture');
    await expect(
      prepareEvalHome(
        operatorStorage,
        join(operatorDataDir, 'evals', 'homes', 'bad-seed'),
        'a2',
        snap,
        fixtureDir,
        ['../MEMORY.md'],
      ),
    ).rejects.toThrow(/\.\./);
  });
});

describe('evalWiringConfig (D6 agent sandbox)', () => {
  it('forces allowLocalFallback false even when the operator opted in', () => {
    const cfg = evalWiringConfig(
      { ...operatorConfig(), execution: { allowLocalFallback: true, docker: { image: IMAGE } } },
      loadTask(),
    );
    expect(cfg.execution?.allowLocalFallback).toBe(false);
  });

  it('runs the task image with the 3x cpu and memory ceiling, capped', () => {
    const task = loadTask();
    expect(evalWiringConfig(operatorConfig(), task).execution?.docker).toMatchObject({
      image: TASK_IMAGE,
      cpu: 3,
      memoryMb: 1536,
    });
    const big = {
      ...task,
      manifest: { ...task.manifest, env: { ...task.manifest.env, cpu: 8, memoryMb: 4096 } },
    };
    expect(evalWiringConfig(operatorConfig(), big).execution?.docker).toMatchObject({
      cpu: 4,
      memoryMb: 8192,
    });
  });
});
