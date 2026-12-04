import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ethosDir, readRawConfig } from '@ethosagent/config';
import { SQLiteGoalStore } from '@ethosagent/goal-store';
import {
  buildLockPayload,
  type CheckSandbox,
  canonicalJson,
  sha256Hex,
} from '@ethosagent/goal-verifier';
import { InMemoryStorage } from '@ethosagent/storage-fs';
import type {
  ExecutableCheck,
  ExecutionPosture,
  LLMProvider,
  Logger,
  ModelRegistry,
  VerifierSpec,
} from '@ethosagent/types';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  createGoalVerification,
  type GoalVerificationInput,
  workerSandboxed,
} from '../goal-verification';

// Why this test exists: createGoalVerification is the ONE place the verifier, review service, evidence
// store, sandbox and judge panel are composed (task D4). Each test names the guarantee it pins; the
// header of goal-verification.ts maps every guarantee to its test. The docker sandbox and the LLM edges
// are stubbed (the `sandbox` seam); the goal store, evidence store, review service and verifier are real.

const IMG = `img@sha256:${'b'.repeat(64)}`;
const PG = `postgres:17@sha256:${'c'.repeat(64)}`;
const LISTING = ['a', 'f', '644', '1', 'd', ''].join('\0');
const STRONG: ExecutableCheck = {
  id: 'c1',
  kind: 'command',
  description: 'build prints ok',
  run: 'pnpm build',
  stdout: { op: 'contains', value: 'ok' },
};
const SPEC: VerifierSpec = { version: 1, checks: [STRONG], rubric: [], threshold: 0.8 };

const logs: string[] = [];
const logger: Logger = {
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

const llm = (name: string): LLMProvider => ({ name }) as unknown as LLMProvider;

const sandbox: CheckSandbox = {
  isAvailable: async () => true,
  manifest: async () => ({ sha256: 'unused', gitHead: 'abc123', listing: LISTING }),
  diff: async () => ({ text: '', changedPaths: [], truncated: false }),
  readFiles: async (_ws, paths) => paths.map((path) => ({ path, error: 'missing' })),
  run: async () => {
    throw new Error('no check runs in these tests');
  },
};

const registry = (): ModelRegistry => ({
  entries: {
    work: { alias: 'work', provider: 'anth', modelId: 'claude-sonnet-5' },
    deep: { alias: 'deep', provider: 'anth', modelId: 'claude-opus-5' },
    gpt: { alias: 'gpt', provider: 'oai', modelId: 'gpt-5' },
    sib: { alias: 'sib', provider: 'anth', modelId: 'claude-haiku-5' },
  },
  default: 'work',
  roles: { deep: 'deep' },
});

type Cfg = GoalVerificationInput['config'];
const baseConfig = (over: Partial<Cfg> = {}): Cfg => ({
  provider: 'anthropic',
  apiKey: 'k',
  model: 'claude-sonnet-5',
  providers: [
    { id: 'anth', provider: 'anthropic', apiKey: 'a' },
    { id: 'oai', provider: 'openai', apiKey: 'b' },
  ],
  modelRegistry: registry(),
  goals: { verifier: { mode: 'optional', image: IMG } },
  ...over,
});

let dataDir: string;
let store: SQLiteGoalStore;
let storage: InMemoryStorage;
let llmFor: ReturnType<typeof vi.fn<(alias: string) => Promise<LLMProvider>>>;
let postures: Record<string, ExecutionPosture | undefined>;
const runnerStub = {
  resumeAfterApproval: vi.fn(async (_id: string) => true),
  rejectAwaitingApproval: vi.fn(async (_id: string, _o: { runUnverified: boolean }) => true),
  resume: vi.fn(async (_id: string) => true),
  steer: vi.fn((_id: string, _m: string) => true),
};

function input(over: Partial<GoalVerificationInput> = {}): GoalVerificationInput {
  return {
    config: baseConfig(),
    dataDir,
    storage,
    goalStore: store,
    usageMeter: { meter: (p) => p },
    llmFor,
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

const blobPath = (h: string) => join(dataDir, 'goals', 'evidence', h.slice(0, 2), h.slice(2));

const mkGoal = (text = 'make the build print ok') =>
  store.create({ userId: 'u', personalityId: 'p', origin: 'cli', title: 't', goalText: text });

beforeEach(async () => {
  dataDir = await mkdtemp(join(tmpdir(), 'goal-verif-'));
  store = new SQLiteGoalStore(':memory:');
  storage = new InMemoryStorage();
  logs.length = 0;
  postures = {};
  llmFor = vi.fn(async (alias: string) => llm(alias));
  for (const f of Object.values(runnerStub)) f.mockClear();
});
afterEach(async () => {
  await rm(dataDir, { recursive: true, force: true });
});

describe('mode and the kill switch', () => {
  it('mode off returns null', async () => {
    const v = await createGoalVerification(
      input({ config: baseConfig({ goals: { verifier: { mode: 'off', image: IMG } } }) }),
    );
    expect(v).toBeNull();
    expect(
      await createGoalVerification(input({ config: baseConfig({ goals: undefined }) })),
    ).toBeNull();
  });

  it('mode off with a non-terminal locked goal composes a finish-only verifier', async () => {
    const g = mkGoal();
    store.saveDraft({
      goalId: g.id,
      spec: SPEC,
      draftSha256: 'd'.repeat(64),
      draftedBy: 'creator',
      notes: null,
    });
    store.updateStatus(g.id, 'running');
    lock(g.id, 'running');
    const v = await createGoalVerification(
      input({ config: baseConfig({ goals: { verifier: { mode: 'off' } } }) }),
    );
    expect(v).not.toBeNull();
    expect(v?.finishOnly).toBe(true);
    expect(v?.mode).toBe('off');
    // The finish-only verifier never parks a new goal for approval, it only verifies locked ones.
    expect(v?.verifier.needsApproval(g)).toMatchObject({ outcome: 'skip' });
  });

  it('mode off with only terminal locked goals builds nothing', async () => {
    const g = mkGoal();
    store.saveDraft({
      goalId: g.id,
      spec: SPEC,
      draftSha256: 'd'.repeat(64),
      draftedBy: 'creator',
      notes: null,
    });
    store.updateStatus(g.id, 'running');
    lock(g.id, 'running');
    store.updateStatus(g.id, 'completed');
    const v = await createGoalVerification(
      input({ config: baseConfig({ goals: { verifier: { mode: 'off' } } }) }),
    );
    expect(v).toBeNull();
  });

  it('a non-off mode without an image is a CONFIG_INVALID error naming the key', async () => {
    await expect(
      createGoalVerification(
        input({
          sandbox: undefined,
          config: baseConfig({ goals: { verifier: { mode: 'required' } } }),
        }),
      ),
    ).rejects.toMatchObject({
      code: 'CONFIG_INVALID',
      cause: expect.stringContaining('goals.verifier.image'),
    });
  });

  it('image without digest is a config error (the parser refuses a tag-only image)', async () => {
    const s = new InMemoryStorage();
    await s.mkdir(ethosDir());
    await s.write(
      join(ethosDir(), 'config.yaml'),
      'provider: anthropic\nmodel: m\napiKey: sk\ngoals.verifier.mode: optional\ngoals.verifier.image: node:22\n',
    );
    await expect(readRawConfig(s)).rejects.toThrow(/sha256/);
  });
});

/** Lock a goal with a real payload (what approveDraft would write). */
function lock(goalId: string, requireStatus: 'running' | 'awaiting_approval') {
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

describe('the judge panel', () => {
  it('judge pick fixed from config aliases', async () => {
    const v = await createGoalVerification(
      input({
        config: baseConfig({
          goals: { verifier: { mode: 'optional', image: IMG, judge: { models: ['sib', 'gpt'] } } },
        }),
      }),
    );
    // `sib` is claude (the worker's family) and is skipped; `gpt` is the first cross-family alias.
    expect(v?.judgeSlots.map((s) => [s.role, s.alias, s.family])).toEqual([
      ['cross', 'gpt', 'openai'],
      ['same', 'worker', 'anthropic'],
    ]);
    expect(llmFor).toHaveBeenCalledTimes(1);
    expect(llmFor).toHaveBeenCalledWith('gpt');
  });

  it('single provider + sameFamily review -> panel has no J1', async () => {
    const v = await createGoalVerification(
      input({
        config: baseConfig({
          goals: { verifier: { mode: 'optional', image: IMG, judge: { models: ['sib'] } } },
        }),
      }),
    );
    expect(v?.judgeSlots.some((s) => s.role === 'cross')).toBe(false);
    expect(llmFor).not.toHaveBeenCalled();
    expect(logs.join('\n')).toMatch(/no cross-family judge \(all_same_family\)/);
  });

  it('an alias the registry lacks is warned about and skipped, not guessed', async () => {
    await createGoalVerification(
      input({
        config: baseConfig({
          goals: {
            verifier: { mode: 'optional', image: IMG, judge: { models: ['ghost', 'gpt'] } },
          },
        }),
      }),
    );
    expect(logs.join('\n')).toMatch(/"ghost", which is not in the model registry/);
    expect(llmFor).toHaveBeenCalledWith('gpt');
  });

  it('an unknown worker family warns with the key to set', async () => {
    await createGoalVerification(
      input({
        workerModelFamilies: () => new Set(['unknown']),
        unknownWorkerAliases: () => ['mine'],
        primaryWorkerFamily: () => 'unknown',
        config: baseConfig({
          goals: { verifier: { mode: 'optional', image: IMG, judge: { models: ['gpt'] } } },
        }),
      }),
    );
    expect(logs.join('\n')).toMatch(/mine is unknown.*goals\.verifier\.families\.<alias>/);
  });

  it('the panel is built from the union of the default and the listed personalities', async () => {
    const seen: string[] = [];
    await createGoalVerification(
      input({
        workerModelFamilies: (id) => {
          seen.push(id);
          return new Set(id === 'coder' ? ['openai'] : ['anthropic']);
        },
        config: baseConfig({
          goals: {
            verifier: {
              mode: 'optional',
              image: IMG,
              personalities: ['coder'],
              judge: { models: ['gpt'] },
            },
          },
        }),
      }),
    );
    expect(seen.sort()).toEqual(['coder', 'p']);
    // gpt is openai = a worker family of `coder`, so no cross judge.
    expect(llmFor).not.toHaveBeenCalled();
  });
});

describe('one review service, one evidence store', () => {
  it("the verifier's autoLock is the review service's", async () => {
    const v = await createGoalVerification(input());
    if (!v) throw new Error('composed nothing');
    const spy = vi.spyOn(v.review, 'autoLock').mockResolvedValue(true);
    const g = mkGoal();
    await v.verifier.autoLock(g);
    expect(spy).toHaveBeenCalledWith(g.id);
  });

  it('evidence is stored under goals/evidence through the compose-time storage', async () => {
    const v = await createGoalVerification(input());
    if (!v) throw new Error('composed nothing');
    const g = mkGoal();
    const row = await v.evidence.put({
      goalId: g.id,
      attemptN: 1,
      criterionId: 'c1',
      kind: 'check_stdout',
      producer: 'runner',
      mime: 'text/plain',
      text: 'hello evidence',
    });
    const blob = blobPath(row.contentSha256);
    expect(await storage.exists(blob)).toBe(true);
  });

  it("prune is handed every goal id, so a blob a goal still references survives another goal's prune", async () => {
    const v = await createGoalVerification(input());
    if (!v) throw new Error('composed nothing');
    const a = mkGoal('a');
    const b = mkGoal('b');
    const put = (goalId: string) =>
      v.evidence.put({
        goalId,
        attemptN: 1,
        criterionId: 'c1',
        kind: 'check_stdout',
        producer: 'runner',
        mime: 'text/plain',
        text: 'same bytes',
      });
    const ra = await put(a.id);
    await put(b.id);
    const r = await v.evidence.prune({ goalIds: [a.id], olderThanMs: 0 });
    expect(r).toEqual({ purged: 1, keptShared: 1 });
    const blob = blobPath(ra.contentSha256);
    expect(await storage.exists(blob)).toBe(true);
  });

  it('puts take the cross-process lock: a held lock refuses the put', async () => {
    const v = await createGoalVerification(input({ evidenceLockWaitMs: 60 }));
    if (!v) throw new Error('composed nothing');
    const { acquireSentinelLock } = await import('../backup/sentinel-lock');
    const { goalEvidenceLockPath } = await import('../goal-evidence-lock');
    const release = await acquireSentinelLock({
      lockPath: goalEvidenceLockPath(dataDir),
      timeoutMs: 0,
      retryMs: 5,
      unreadableStaleMs: 60_000,
      refusal: () => 'held',
    });
    const g = mkGoal();
    await expect(
      v.evidence.put({
        goalId: g.id,
        attemptN: 1,
        criterionId: null,
        kind: 'check_stdout',
        producer: 'runner',
        mime: 'text/plain',
        text: 'x',
      }),
    ).rejects.toThrow(/goal evidence: .*still held/);
    release();
  });
});

describe('the lock the review service builds', () => {
  it('the built lock carries the real baseline sha and the configured images', async () => {
    const v = await createGoalVerification(
      input({
        config: baseConfig({
          goals: { verifier: { mode: 'optional', image: IMG, images: { postgres: PG } } },
        }),
      }),
    );
    if (!v) throw new Error('composed nothing');
    const g = mkGoal();
    store.saveDraft({
      goalId: g.id,
      spec: SPEC,
      draftSha256: sha256Hex(canonicalJson(SPEC)),
      draftedBy: 'creator',
      notes: null,
    });
    store.updateStatus(g.id, 'awaiting_approval');
    const d = store.latestDraft(g.id);
    if (!d) throw new Error('no draft');
    const lockRow = await v.review.approveDraft({
      goalId: g.id,
      rev: d.rev,
      draftSha256: d.draftSha256,
      actor: 'u',
      via: 'cli',
      operator: true,
      acknowledgeWeak: false,
    });
    expect(lockRow.payload.baseline.manifestSha256).toBe(sha256Hex(LISTING));
    expect(lockRow.payload.baseline.manifestSha256).toMatch(/^[0-9a-f]{64}$/);
    expect(lockRow.payload.baseline.gitHead).toBe('abc123');
    expect(lockRow.payload.sandbox).toEqual({ image: IMG, imagesByDriver: { postgres: PG } });
    expect(runnerStub.resumeAfterApproval).toHaveBeenCalledWith(g.id);
  });

  it('a locked file the workspace cannot supply refuses the approval', async () => {
    const v = await createGoalVerification(input());
    if (!v) throw new Error('composed nothing');
    const spec: VerifierSpec = {
      ...SPEC,
      checks: [{ ...STRONG, kind: 'command', lockFiles: ['tests/a.test.ts'] } as ExecutableCheck],
    };
    const g = mkGoal();
    store.saveDraft({
      goalId: g.id,
      spec,
      draftSha256: sha256Hex(canonicalJson(spec)),
      draftedBy: 'creator',
      notes: null,
    });
    store.updateStatus(g.id, 'awaiting_approval');
    const d = store.latestDraft(g.id);
    if (!d) throw new Error('no draft');
    await expect(
      v.review.approveDraft({
        goalId: g.id,
        rev: d.rev,
        draftSha256: d.draftSha256,
        actor: 'u',
        via: 'cli',
        operator: true,
        acknowledgeWeak: false,
      }),
    ).rejects.toMatchObject({ code: 'lock_mismatch' });
  });
});

describe('posture and surfaces', () => {
  it('workerSandboxed is true only for the docker and ssh backends', () => {
    const at = (backend: string) => ({ backend }) as unknown as ExecutionPosture;
    expect(workerSandboxed(at('docker'))).toBe(true);
    expect(workerSandboxed(at('ssh'))).toBe(true);
    for (const b of ['local', 'sandbox', 'none']) expect(workerSandboxed(at(b))).toBe(false);
    expect(workerSandboxed(undefined)).toBe(false);
  });

  it('the execution posture is looked up per verified goal, never at compose', async () => {
    const lookups: string[] = [];
    await createGoalVerification(
      input({
        executionPostureFor: (id) => {
          lookups.push(id);
          return undefined;
        },
      }),
    );
    expect(lookups).toEqual([]);
  });

  it('channelApprovers come from goals.verifier.channelApprovers and default to nobody', async () => {
    const v = await createGoalVerification(
      input({
        config: baseConfig({
          goals: {
            verifier: { mode: 'optional', image: IMG, channelApprovers: { slack: ['U1', 'U2'] } },
          },
        }),
      }),
    );
    expect([...(v?.channelApprovers('slack') ?? [])]).toEqual(['U1', 'U2']);
    expect(v?.channelApprovers('discord').size).toBe(0);
  });

  it('configuredDrivers lists the SQL drivers with an image, dockerAvailable asks the sandbox', async () => {
    const v = await createGoalVerification(
      input({
        config: baseConfig({
          goals: { verifier: { mode: 'optional', image: IMG, images: { postgres: PG } } },
        }),
      }),
    );
    expect([...(v?.configuredDrivers() ?? [])]).toEqual(['postgres']);
    expect(await v?.dockerAvailable()).toBe(true);
    expect(await v?.diskCapNote()).toBeNull(); // an injected sandbox has no quota probe
  });
});
