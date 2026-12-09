import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DefaultHookRegistry } from '@ethosagent/core';
import { GoalRunner } from '@ethosagent/goal-runner';
import { ReviewGoalStore } from '@ethosagent/goal-store/review';
import {
  buildLockPayload,
  type CheckRunResult,
  type CheckSandbox,
  sha256Hex,
} from '@ethosagent/goal-verifier';
import { InMemoryStorage } from '@ethosagent/storage-fs';
import type { AgentEvent, ExecutableCheck, Logger, VerifierSpec } from '@ethosagent/types';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createGoalVerification } from '../goal-verification';

// Why this test exists (task D4 carry, "pin"): `GoalRunner.resume` of a goal that was locked but never ran
// (no attempt rows) goes through `startGoal`, and the baseline listing must still be captured there, or the
// first verify finds no baseline and the goal ends in review. The REAL composition (`createGoalVerification`),
// runner, store and evidence store are used; only the docker sandbox is a stub.

const IMG = `img@sha256:${'b'.repeat(64)}`;
const LISTING = ['a', 'f', '644', '1', 'd', ''].join('\0');
const CHECK: ExecutableCheck = {
  id: 'c1',
  kind: 'command',
  description: 'build prints ok',
  run: 'pnpm build',
  stdout: { op: 'contains', value: 'ok' },
};
const SPEC: VerifierSpec = { version: 1, checks: [CHECK], rubric: [], threshold: 0.8 };
const logger: Logger = {
  debug: () => {},
  info: () => {},
  warn: () => {},
  error: () => {},
  child() {
    return logger;
  },
};
const ran = (over: Partial<CheckRunResult>): CheckRunResult => ({
  exitCode: 0,
  timedOut: false,
  setupFailed: false,
  setupCause: null,
  stdout: 'build ok',
  stderr: '',
  stdoutTruncated: false,
  stderrTruncated: false,
  junit: null,
  junitCause: null,
  durationMs: 1,
  attestation: null,
  ...over,
});

let dataDir: string;
beforeEach(async () => {
  dataDir = await mkdtemp(join(tmpdir(), 'goal-resume-baseline-'));
});
afterEach(async () => {
  await rm(dataDir, { recursive: true, force: true });
});

async function waitFor(cond: () => boolean, what: string): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < 3000) {
    if (cond()) return;
    await new Promise((r) => setTimeout(r, 5));
  }
  throw new Error(`timed out waiting for ${what}`);
}

describe('resume() of a locked goal that never ran', () => {
  it('captures the baseline, then verifies against it', async () => {
    const store = new ReviewGoalStore(':memory:');
    let manifests = 0;
    const sandbox: CheckSandbox = {
      isAvailable: async () => true,
      manifest: async () => {
        manifests++;
        return { sha256: 'unused', gitHead: null, listing: LISTING };
      },
      diff: async () => ({ text: '', changedPaths: [], truncated: false }),
      readFiles: async (_ws, paths) => paths.map((path) => ({ path, error: 'missing' })),
      run: async () => ran({}),
    };
    let runner: GoalRunner | undefined;
    const v = await createGoalVerification({
      config: {
        provider: 'anthropic',
        apiKey: 'k',
        model: 'm',
        goals: { verifier: { mode: 'optional', image: IMG } },
      },
      dataDir,
      storage: new InMemoryStorage(),
      goalStore: store,
      usageMeter: { meter: (p) => p },
      llmFor: async () => {
        throw new Error('no judge');
      },
      llmForProvider: async () => {
        throw new Error('no judge');
      },
      mainLlm: {} as never,
      workerModelFamilies: () => new Set(['anthropic']),
      executionPostureFor: () => undefined,
      workdirFor: () => '/work',
      secrets: {
        get: async () => null,
        set: async () => {},
        delete: async () => {},
        list: async () => [],
      },
      logger,
      runner: () => {
        if (!runner) throw new Error('runner not built');
        return runner;
      },
      defaultPersonalityId: 'p',
      sandbox,
    });
    if (!v) throw new Error('composed nothing');
    runner = new GoalRunner({
      store,
      hooks: new DefaultHookRegistry(),
      verifier: v.verifier,
      verifierMode: 'optional',
      judgeCheck: async () => {
        throw new Error('the legacy judge must not run');
      },
      runAttempt: async function* (): AsyncGenerator<AgentEvent> {
        // A tool call: an attempt that runs none did no work and is not verified (goal-runner no-work.ts).
        yield { type: 'tool_start', toolCallId: 't1', toolName: 'write_file', args: {} };
        yield { type: 'done', text: 'out', turnCount: 1 };
      },
    });

    const goal = store.create({
      userId: 'u',
      personalityId: 'p',
      origin: 'cli',
      title: 't',
      goalText: 'make the build print ok',
    });
    const built = buildLockPayload({
      goalId: goal.id,
      goalTextSha256: sha256Hex(goal.goalText),
      spec: SPEC,
      lockedFiles: [],
      baseline: { gitHead: null, manifestSha256: sha256Hex(LISTING) },
      sandbox: { image: IMG, imagesByDriver: {} },
      judge: { panel: [] },
    });
    store.lockChecks({
      goalId: goal.id,
      payload: built.payload,
      payloadSha256: built.sha256,
      approvedBy: 'u',
      approvedVia: 'creator',
      tier: 'T0',
    });
    store.updateStatus(goal.id, 'interrupted');
    expect(store.getAttempts(goal.id)).toHaveLength(0);

    expect(await runner.resume(goal.id)).toBe(true);
    await waitFor(() => store.get(goal.id)?.status === 'completed', 'completed');
    await runner.whenIdle();

    const baselines = store
      .listEvidence(goal.id)
      .filter((r) => r.criterionId === 'workspace_manifest');
    expect(baselines).toHaveLength(1);
    expect(manifests).toBeGreaterThan(0);
    // `executionPostureFor` is undefined (an unsandboxed worker), so the level is `verified_host`, not `verified`.
    expect(store.get(goal.id)?.verificationLevel).toBe('verified_host');
  });
});
