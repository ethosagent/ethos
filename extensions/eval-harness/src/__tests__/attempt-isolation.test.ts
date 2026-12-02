import { runPool } from '@ethosagent/batch-runner';
import type { AgentEvent, AgentLoop } from '@ethosagent/core';
import { describe, expect, it } from 'vitest';
import type { CheckerContext } from '../checkers';
import type { LoadedTask } from '../suite/loader';
import type { EvalTask } from '../suite/schema';
import { type EvalResultSink, type ResolvedRunSpec, SuiteRunner } from '../suite-runner';

const DIGEST =
  'ghcr.io/ethos/eval@sha256:dddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddd';

class TrackStorage {
  paths = new Set<string>();
  files = new Map<string, string>();

  seed(path: string, content: string): void {
    this.files.set(path, content);
    this.paths.add(path);
  }

  async mkdir(): Promise<void> {}
  async exists(path: string): Promise<boolean> {
    if (this.files.has(path) || this.paths.has(path)) return true;
    const prefix = `${path}/`;
    for (const file of this.files.keys()) {
      if (file.startsWith(prefix)) return true;
    }
    return false;
  }

  async listEntries(dir: string): Promise<Array<{ name: string; isDir: boolean }>> {
    const prefix = `${dir}/`;
    const children = new Map<string, boolean>();
    for (const file of this.files.keys()) {
      if (!file.startsWith(prefix)) continue;
      const rest = file.slice(prefix.length);
      const name = rest.split('/')[0];
      if (!name) continue;
      children.set(name, rest.includes('/'));
    }
    return [...children.entries()].map(([name, isDir]) => ({ name, isDir }));
  }

  async read(path: string): Promise<string | null> {
    return this.files.get(path) ?? null;
  }

  async readBytes(path: string): Promise<Uint8Array | null> {
    const text = this.files.get(path);
    if (text === undefined) return null;
    return new TextEncoder().encode(text);
  }

  async write(path: string, content: string | Uint8Array): Promise<void> {
    const text = typeof content === 'string' ? content : new TextDecoder().decode(content);
    this.files.set(path, text);
    this.paths.add(path);
  }

  async append(): Promise<void> {}
  async remove(): Promise<void> {}
  async list(): Promise<string[]> {
    return [];
  }

  async mtime(): Promise<number | null> {
    return null;
  }
}

function task(): LoadedTask {
  const manifest: EvalTask = {
    schemaVersion: 1,
    id: 'engineer/bugfix/iso',
    personality: 'engineer',
    category: 'bugfix',
    difficulty: 'easy',
    input: { prompt: 'go' },
    env: {
      image: DIGEST,
      network: 'none',
      memoryMb: 512,
      cpu: 1,
      timeoutSec: 600,
    },
    checker: { kind: 'answer', run: '{"match":"contains","expected":"ok"}' },
    budget: { maxCostUsd: 1, maxToolCalls: 10 },
    source: { kind: 'authored' },
  };
  return {
    manifest,
    dir: '/bank/tasks/iso',
    split: 'train',
    hasChecker: true,
    hasSolution: false,
    taskYaml: '',
  };
}

function sink(): EvalResultSink {
  return {
    startRun: () => {},
    recordAttempt: () => {},
    finishRun: () => {},
  };
}

describe('SuiteRunner attempt isolation', () => {
  it('keeps checker off the workspace during the agent loop and disposes before grading', async () => {
    const storage = new TrackStorage();
    storage.seed('/bank/tasks/iso/checker/run.sh', '#!/bin/sh\necho ok');
    const checkerMount = '/runs/run-1/att-1/checker';
    const workspace = '/runs/run-1/att-1/workspace';

    let loopDisposed = false;
    let checkerRan = false;
    let checkerCopiedDuringLoop = false;

    const loop: AgentLoop = {
      run: async function* () {
        checkerCopiedDuringLoop = [...storage.files.keys()].some((p) =>
          p.startsWith(`${checkerMount}/`),
        );
        yield { type: 'done', text: 'ok', turnCount: 1 } satisfies AgentEvent;
      },
    } as unknown as AgentLoop;

    const spec: ResolvedRunSpec = {
      runId: 'run-1',
      runSeed: 's',
      trigger: 'cli',
      budgetUsd: 10,
      concurrency: 1,
      plannedAttempts: 1,
      p90CostPerTask: 0.1,
      attempts: [{ attemptId: 'att-1', task: task(), suiteId: 'engineer', attempt: 1 }],
      storage,
      runDir: '/runs/run-1',
      personalitySnap: {
        files: new Map([['personalities/engineer/SOUL.md', 'x']]),
        hash: 'h',
      },
      agentModel: 'm',
      sandbox: {
        run: async () => ({ exitCode: 0, stdout: '', stderr: '' }),
        isAvailable: async () => true,
      },
    };

    const runner = new SuiteRunner({
      pool: runPool,
      sink: sink(),
      now: () => 0,
      prepareHome: async () => ({
        root: '/runs/run-1/att-1',
        workspace,
        personalityHash: 'h',
        dispose: async () => {},
      }),
      createLoop: async () => ({
        loop,
        dispose: async () => {
          loopDisposed = true;
        },
      }),
      checker: async (_spec, ctx: CheckerContext) => {
        checkerRan = true;
        expect(loopDisposed).toBe(true);
        expect(ctx.checkerDir).toBe(checkerMount);
        expect(ctx.workspaceDir).toBe(workspace);
        return { pass: true, score: 1, detail: 'ok', graderCostUsd: 0, infra: false };
      },
    });

    await runner.run(spec);
    expect(checkerCopiedDuringLoop).toBe(false);
    expect(checkerRan).toBe(true);
    expect(storage.files.has(`${checkerMount}/run.sh`)).toBe(true);
  });

  it('drains the iterator to exhaustion after done', async () => {
    const phases: string[] = [];
    const loop: AgentLoop = {
      run: async function* () {
        phases.push('before-done');
        yield { type: 'done', text: 'done', turnCount: 1 } satisfies AgentEvent;
        phases.push('after-done-yield');
        yield { type: 'text_delta', text: '!' } satisfies AgentEvent;
        phases.push('after-extra-yield');
      },
    } as unknown as AgentLoop;

    const runner = new SuiteRunner({
      pool: runPool,
      sink: sink(),
      now: () => 0,
      prepareHome: async () => ({
        root: '/h',
        workspace: '/h/ws',
        personalityHash: 'h',
        dispose: async () => {},
      }),
      createLoop: async () => ({
        loop,
        dispose: async () => {
          phases.push('disposed');
        },
      }),
      checker: async () => {
        phases.push('checker');
        return { pass: true, score: 1, detail: 'ok', graderCostUsd: 0, infra: false };
      },
    });

    const spec: ResolvedRunSpec = {
      runId: 'run-1',
      runSeed: 's',
      trigger: 'cli',
      budgetUsd: 10,
      concurrency: 1,
      plannedAttempts: 1,
      p90CostPerTask: 0.1,
      attempts: [{ attemptId: 'a1', task: task(), suiteId: 'engineer', attempt: 1 }],
      storage: new TrackStorage(),
      runDir: '/runs/run-1',
      personalitySnap: { files: new Map([['personalities/engineer/SOUL.md', 'x']]), hash: 'h' },
      agentModel: 'm',
      sandbox: {
        run: async () => ({ exitCode: 0, stdout: '', stderr: '' }),
        isAvailable: async () => true,
      },
    };

    await runner.run(spec);
    expect(phases).toEqual([
      'before-done',
      'after-done-yield',
      'after-extra-yield',
      'disposed',
      'checker',
    ]);
  });
});
