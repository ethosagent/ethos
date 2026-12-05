import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ReviewGoalStore } from '@ethosagent/goal-store/review';
import { buildLockPayload, type CheckSandbox, sha256Hex } from '@ethosagent/goal-verifier';
import { InMemoryStorage } from '@ethosagent/storage-fs';
import type {
  ExecutableCheck,
  ExecutionPosture,
  LLMProvider,
  Logger,
  ModelRegistry,
  VerifierSpec,
} from '@ethosagent/types';
import { afterEach, beforeEach, vi } from 'vitest';
import type { GoalVerificationInput } from '../goal-verification';

// Shared setup of the goal-verification*.test.ts files (createGoalVerification, task D4). The exported `let`s are
// live bindings: `useGoalVerificationFixtures()`, called at a test file's top level, re-creates them before each test.

export const IMG = `img@sha256:${'b'.repeat(64)}`;
export const PG = `postgres:17@sha256:${'c'.repeat(64)}`;
export const LISTING = ['a', 'f', '644', '1', 'd', ''].join('\0');
export const STRONG: ExecutableCheck = {
  id: 'c1',
  kind: 'command',
  description: 'build prints ok',
  run: 'pnpm build',
  stdout: { op: 'contains', value: 'ok' },
};
export const SPEC: VerifierSpec = { version: 1, checks: [STRONG], rubric: [], threshold: 0.8 };

export const logs: string[] = [];
export const logger: Logger = {
  debug: () => {},
  info: () => {},
  warn: (m: string) => {
    logs.push(m);
  },
  error: () => {},
  child() {
    return logger;
  },
};

export const llm = (name: string): LLMProvider => ({ name }) as unknown as LLMProvider;

export const sandbox: CheckSandbox = {
  isAvailable: async () => true,
  manifest: async () => ({ sha256: 'unused', gitHead: 'abc123', listing: LISTING }),
  diff: async () => ({ text: '', changedPaths: [], truncated: false }),
  readFiles: async (_ws, paths) => paths.map((path) => ({ path, error: 'missing' })),
  run: async () => {
    throw new Error('no check runs in these tests');
  },
};

export const registry = (): ModelRegistry => ({
  entries: {
    work: { alias: 'work', provider: 'anth', modelId: 'claude-sonnet-5' },
    deep: { alias: 'deep', provider: 'anth', modelId: 'claude-opus-5' },
    gpt: { alias: 'gpt', provider: 'oai', modelId: 'gpt-5' },
    sib: { alias: 'sib', provider: 'anth', modelId: 'claude-haiku-5' },
    gem: { alias: 'gem', provider: 'goog', modelId: 'gemini-3-pro' },
  },
  default: 'work',
  roles: { deep: 'deep' },
});

export type Cfg = GoalVerificationInput['config'];
export const baseConfig = (over: Partial<Cfg> = {}): Cfg => ({
  provider: 'anthropic',
  apiKey: 'k',
  model: 'claude-sonnet-5',
  providers: [
    { id: 'anth', provider: 'anthropic', apiKey: 'a' },
    { id: 'oai', provider: 'openai', apiKey: 'b' },
    { id: 'goog', provider: 'gemini', apiKey: 'c' },
  ],
  modelRegistry: registry(),
  goals: { verifier: { mode: 'optional', image: IMG } },
  ...over,
});

export let dataDir: string;
export let store: ReviewGoalStore;
export let storage: InMemoryStorage;
export let llmFor: ReturnType<typeof vi.fn<(alias: string) => Promise<LLMProvider>>>;
export let llmForProvider: ReturnType<typeof vi.fn<(key: string) => Promise<LLMProvider>>>;
export const metered: Array<[unknown, string]> = [];
export let postures: Record<string, ExecutionPosture | undefined>;
export const runnerStub = {
  rejectAwaitingApproval: vi.fn(async (_id: string, _o: { runUnverified: boolean }) => true),
  resume: vi.fn(async (_id: string) => true),
  steer: vi.fn((_id: string, _m: string) => true),
  finishReview: vi.fn(() => null),
};

export function input(over: Partial<GoalVerificationInput> = {}): GoalVerificationInput {
  return {
    config: baseConfig(),
    dataDir,
    storage,
    goalStore: store,
    usageMeter: { meter: (p, kind) => (metered.push([p, kind]), p) },
    llmFor,
    llmForProvider,
    mainLlm: llm('main'),
    workerModelFamilies: () => new Set(['anthropic']),
    primaryWorkerFamily: () => 'anthropic',
    executionPostureFor: (id) => postures[id],
    workdirFor: () => '/work',
    secrets: { resolve: async () => undefined } as unknown as GoalVerificationInput['secrets'],
    logger,
    runner: () => runnerStub,
    defaultPersonalityId: 'p',
    sandbox,
    evidenceLockWaitMs: 500,
    ...over,
  };
}

export const blobPath = (h: string) =>
  join(dataDir, 'goals', 'evidence', h.slice(0, 2), h.slice(2));

export const mkGoal = (text = 'make the build print ok') =>
  store.create({ userId: 'u', personalityId: 'p', origin: 'cli', title: 't', goalText: text });

export function useGoalVerificationFixtures(): void {
  beforeEach(async () => {
    dataDir = await mkdtemp(join(tmpdir(), 'goal-verif-'));
    store = new ReviewGoalStore(':memory:');
    storage = new InMemoryStorage();
    logs.length = 0;
    metered.length = 0;
    postures = {};
    llmFor = vi.fn(async (alias: string) => llm(alias));
    llmForProvider = vi.fn(async (key: string) => llm(`provider:${key}`));
    for (const f of Object.values(runnerStub)) f.mockClear();
  });
  afterEach(async () => {
    await rm(dataDir, { recursive: true, force: true });
  });
}

/** Lock a goal with a real payload (what approveDraft would write). */
export function lock(goalId: string, requireStatus: 'running' | 'awaiting_approval') {
  const built = buildLockPayload({
    goalId,
    goalTextSha256: sha256Hex('x'),
    spec: SPEC,
    lockedFiles: [],
    baseline: { gitHead: null, manifestSha256: sha256Hex(LISTING) },
    sandbox: { image: IMG, imagesByDriver: {} },
    judge: { panel: [] },
  });
  store.lockChecks(
    {
      goalId,
      payload: built.payload,
      payloadSha256: built.sha256,
      approvedBy: 'u',
      approvedVia: 'creator',
      tier: 'T0',
    },
    { requireStatus },
  );
}
