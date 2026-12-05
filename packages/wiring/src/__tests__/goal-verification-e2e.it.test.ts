// Docker-gated end to end: createGoalVerification with a REAL lazy DockerCheckSandbox, real FsStorage, real
// ReviewGoalStore and the real GoalRunner; only the LLM worker is faked. Skipped unless a daemon answers
// `docker info` AND ETHOS_TEST_DOCKER_IMAGE names a local digest-pinned image with sh and coreutils
// (e.g. debian@sha256:...). No CI job runs it; run it locally:
//   ETHOS_TEST_DOCKER_IMAGE=debian@sha256:<digest> pnpm vitest run packages/wiring/src/__tests__/goal-verification-e2e.it.test.ts
// Pins: a failing locked check drives a retry whose text names the failed check (never "High score"), attempt 1
// emits attempt_start, and the passing second attempt is `verified` (docker posture).
import { spawn, spawnSync } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DefaultHookRegistry } from '@ethosagent/core';
import { GoalRunner } from '@ethosagent/goal-runner';
import { ReviewGoalStore } from '@ethosagent/goal-store/review';
import { FsStorage } from '@ethosagent/storage-fs';
import type {
  AgentEvent,
  ExecutionPosture,
  LLMProvider,
  Logger,
  VerifierSpec,
} from '@ethosagent/types';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createGoalVerification } from '../goal-verification';

const IMAGE = process.env.ETHOS_TEST_DOCKER_IMAGE ?? '';

function dockerInfoOk(): Promise<boolean> {
  return new Promise((resolve) => {
    const c = spawn('docker', ['info'], { stdio: 'ignore' });
    c.on('close', (code) => resolve(code === 0));
    c.on('error', () => resolve(false));
  });
}

const logger: Logger = {
  debug: () => {},
  info: () => {},
  warn: () => {},
  error: () => {},
  child() {
    return logger;
  },
};

async function waitFor(cond: () => boolean, what: string, ms = 180_000): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < ms) {
    if (cond()) return;
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error(`timed out waiting for ${what}`);
}

let enabled = false;
let root = '';
beforeAll(async () => {
  enabled = IMAGE.length > 0 && (await dockerInfoOk());
});
afterAll(async () => {
  if (!enabled) return;
  // Only the containers this composition names (ethos-verify-*).
  const ids = spawnSync('docker', ['ps', '-aq', '--filter', 'name=ethos-verify'], {
    encoding: 'utf8',
  })
    .stdout.split('\n')
    .filter(Boolean);
  if (ids.length > 0) spawnSync('docker', ['rm', '-f', ...ids]);
  if (root) await rm(root, { recursive: true, force: true });
});

describe('goal verification end to end (docker)', () => {
  it('a failing check retries with the failed-check text, then verifies', async (ctx) => {
    if (!enabled) return ctx.skip();
    root = await mkdtemp(join(tmpdir(), 'ethos-goal-e2e-'));
    const dataDir = join(root, 'ethos');
    const ws = join(root, 'ws');
    const storage = new FsStorage();
    await storage.mkdir(dataDir);
    await storage.mkdir(ws);
    await writeFile(join(ws, 'README.md'), 'hello\n');
    const store = new ReviewGoalStore(':memory:');

    let runner: GoalRunner | undefined;
    const v = await createGoalVerification({
      config: {
        provider: 'anthropic',
        apiKey: 'k',
        model: 'claude-sonnet-5',
        goals: { verifier: { mode: 'optional', image: IMAGE, diskMb: 0, memoryMb: 256 } },
      },
      dataDir,
      storage,
      goalStore: store,
      usageMeter: { meter: (p: LLMProvider) => p },
      llmFor: async () => {
        throw new Error('no judge alias');
      },
      mainLlm: { name: 'fake' } as unknown as LLMProvider,
      workerModelFamilies: () => new Set(['anthropic']),
      primaryWorkerFamily: () => 'anthropic',
      executionPostureFor: () => ({ backend: 'docker' }) as unknown as ExecutionPosture,
      workdirFor: () => ws,
      secrets: { resolve: async () => undefined } as never,
      logger,
      runner: () => {
        if (!runner) throw new Error('runner not bound');
        return runner;
      },
      defaultPersonalityId: 'p',
    } as never);
    if (!v) throw new Error('verification was not composed');

    const messages: string[] = [];
    let attempt = 0;
    runner = new GoalRunner({
      store,
      hooks: new DefaultHookRegistry(),
      verifier: v.verifier,
      verifierMode: v.mode,
      logger,
      judgeCheck: async () => {
        throw new Error('the legacy judge must not run');
      },
      runPlan: async function* (): AsyncGenerator<AgentEvent> {
        yield { type: 'done', text: 'PLAN: create done.txt', turnCount: 1 };
      },
      // Attempt 1 claims success without doing the work; attempt 2 creates the file.
      runAttempt: async function* (_key: string, first: string): AsyncGenerator<AgentEvent> {
        attempt++;
        messages.push(first);
        if (attempt >= 2) await writeFile(join(ws, 'done.txt'), 'done\n');
        yield {
          type: 'done',
          text: attempt >= 2 ? 'created done.txt' : 'done (not really)',
          turnCount: 1,
        };
      },
    } as never);

    const spec: VerifierSpec = {
      version: 1,
      checks: [
        {
          id: 'done',
          kind: 'command',
          description: 'done.txt exists',
          run: 'test -f done.txt && echo present',
          stdout: { op: 'contains', value: 'present' },
        },
      ],
      rubric: [],
      threshold: 0.8,
    };
    const goal = store.create({
      userId: 'u',
      personalityId: 'p',
      origin: 'cli',
      title: 't',
      goalText: 'create done.txt in the workspace',
      verifierSpec: spec,
      maxAttempts: 3,
    } as never);
    await runner.startGoal(goal.id);
    const settled = new Set([
      'completed',
      'exhausted',
      'failed',
      'cancelled',
      'needs_review',
      'awaiting_approval',
    ]);
    await waitFor(() => settled.has(store.get(goal.id)?.status ?? ''), 'goal to settle', 120_000);
    await runner.whenIdle();

    const trail = JSON.stringify(store.getEvents(goal.id).map((e) => [e.eventType, e.payload]));
    expect(store.get(goal.id)?.status, trail).toBe('completed');
    expect(store.get(goal.id)?.verificationLevel).toBe('verified');
    expect(attempt).toBe(2);
    const starts = store.getEvents(goal.id).filter((e) => e.eventType === 'attempt_start').length;
    expect(starts).toBe(2);
    expect(messages[1]).toContain('A locked check failed');
    expect(messages[1]).not.toContain('High score');
  }, 300_000);
});
