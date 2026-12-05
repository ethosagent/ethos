import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { EthosConfig } from '@ethosagent/config';
import type { Goal, GoalCheckDraft, GoalCheckLock } from '@ethosagent/types';
import { describe, expect, it, vi } from 'vitest';
import { runGoals } from '../commands/goals';
import { createGoalsLoader, type GoalsLoaderDeps } from '../commands/goals-loader';

// Why this test exists: `ethos goals` used to get `async () => null` as its loader, so the command always
// said "not enabled". The loader now returns the ONE review service wiring composed (`result.goals.review`),
// and releases the loop it built through `releaseCommandRuntime` like every one-shot command.

const config = { provider: 'anthropic', model: 'm', apiKey: 'k' } as unknown as EthosConfig;
const goal = { id: 'g1', status: 'awaiting_approval' } as unknown as Goal;
const draft = { goalId: 'g1', rev: 1 } as unknown as GoalCheckDraft;
const lock = null as GoalCheckLock | null;

function fakeRuntime(goals: Record<string, unknown>) {
  return {
    goals: { store: { get: (id: string) => (id === 'g1' ? goal : null) }, ...goals },
    dispose: vi.fn(async () => {}),
    drain: vi.fn(async () => {}),
    loop: {},
  };
}

function deps(runtime: ReturnType<typeof fakeRuntime>): GoalsLoaderDeps & {
  released: unknown[];
} {
  const released: unknown[] = [];
  return {
    loadConfig: async () => config,
    createLoop: vi.fn(async () => runtime) as unknown as GoalsLoaderDeps['createLoop'],
    gate: vi.fn(() => () => {}),
    release: async (r) => {
      released.push(r);
    },
    out: () => {},
    err: () => {},
    released,
  };
}

describe('createGoalsLoader', () => {
  it('returns null when wiring composed no review service (mode off), so the command says it is not enabled', async () => {
    const rt = fakeRuntime({});
    const loader = createGoalsLoader(deps(rt));
    expect(await loader.load()).toBeNull();
  });

  it('returns the composed review service, store reads and docker probe unchanged', async () => {
    const review = { approveDraft: vi.fn(), rejectDraft: vi.fn() };
    const dockerAvailable = vi.fn(async () => true);
    const rt = fakeRuntime({
      review,
      dockerAvailable,
      verification: { latestDraft: () => draft, getLock: () => lock },
    });
    const loader = createGoalsLoader(deps(rt));
    const d = await loader.load();
    expect(d?.review).toBe(review);
    expect(d?.dockerAvailable).toBe(dockerAvailable);
    expect(d?.store.get('g1')).toBe(goal);
    expect(d?.store.latestDraft('g1')).toBe(draft);
    expect(d?.store.getLock('g1')).toBeNull();
    // `alreadyPassing` is never supplied: nothing produces the baseline run (goal-verification.ts).
    expect(d && 'alreadyPassing' in d).toBe(false);
  });

  it('hands the composed evidence store to the command, so `evidence <id> <sha>` can read bytes', async () => {
    const evidence = { read: vi.fn() };
    const rt = fakeRuntime({
      review: { approveDraft: vi.fn() },
      dockerAvailable: async () => true,
      verification: { latestDraft: () => draft, getLock: () => lock, listEvidence: () => [] },
      composed: { evidence },
    });
    const d = await createGoalsLoader(deps(rt)).load();
    expect(d?.evidence).toBe(evidence);
  });

  it('evidence prune uses the composed evidence owner and goals.verifier.evidenceRetentionDays', async () => {
    const counts = { purged: 1, keptShared: 0, blobsRemoved: 1, bytesFreed: 4 };
    const prune = vi.fn(async () => counts);
    const evidence = { read: vi.fn(), prune };
    const rt = fakeRuntime({
      review: { approveDraft: vi.fn() },
      dockerAvailable: async () => true,
      verification: { latestDraft: () => draft, getLock: () => lock, listEvidence: () => [] },
      composed: { evidence },
    });
    rt.goals.store = { ...rt.goals.store, list: () => [goal] } as never;
    const withDays = {
      ...config,
      goals: { verifier: { evidenceRetentionDays: 30 } },
    } as unknown as EthosConfig;
    const d = await createGoalsLoader({ ...deps(rt), loadConfig: async () => withDays }).load();
    expect(d?.evidencePrune?.retentionDays).toBe(30);
    const input = { olderThanMs: 5, dryRun: true };
    expect(await d?.evidencePrune?.run(input)).toBe(counts);
    expect(prune).toHaveBeenCalledWith(input);
  });

  it('no evidence pruner composed: evidencePrune is absent', async () => {
    const rt = fakeRuntime({
      review: { approveDraft: vi.fn() },
      dockerAvailable: async () => true,
      verification: { latestDraft: () => draft, getLock: () => lock, listEvidence: () => [] },
      composed: { evidence: { read: vi.fn() } },
    });
    const d = await createGoalsLoader(deps(rt)).load();
    expect(d && 'evidencePrune' in d).toBe(false);
  });

  it('gates the loop non-interactively: nobody can answer a prompt in a one-shot command', async () => {
    const rt = fakeRuntime({});
    const d = deps(rt);
    await createGoalsLoader(d).load();
    expect(d.gate).toHaveBeenCalledTimes(1);
  });

  it('cleanup releases the loop it built, once, and is a no-op when none was built', async () => {
    const rt = fakeRuntime({});
    const d = deps(rt);
    const loader = createGoalsLoader(d);
    await loader.cleanup();
    expect(d.released).toEqual([]);
    await loader.load();
    await loader.cleanup();
    await loader.cleanup();
    expect(d.released).toEqual([rt]);
  });

  it("the run face comes from the loop's executor, and cleanup runs after whenIdle", async () => {
    const order: string[] = [];
    const created = { id: 'g9', title: 't', status: 'completed' };
    const store = {
      get: () => created,
      create: vi.fn(() => created),
    };
    const executor = {
      canExecute: () => true,
      startGoal: vi.fn(async () => {
        order.push('startGoal');
      }),
      whenIdle: vi.fn(async () => {
        order.push('whenIdle');
      }),
    };
    const rt = fakeRuntime({
      store,
      executor,
      review: { approveDraft: vi.fn() },
      dockerAvailable: async () => true,
      verification: { latestDraft: () => draft, getLock: () => lock, listEvidence: () => [] },
      composed: {
        evidence: { read: vi.fn() },
        configuredDrivers: () => new Set(['sqlite']),
        verifies: (id: string) => id === 'default',
      },
    });
    const d = deps(rt);
    const withPersonality = { ...config, personality: 'default' } as unknown as EthosConfig;
    const loader = createGoalsLoader({
      ...d,
      loadConfig: async () => withPersonality,
      release: async (r) => {
        order.push('release');
        d.released.push(r);
      },
    });
    const cmd = await loader.load();
    expect(cmd?.run?.personalityId).toBe('default');
    expect(cmd?.run?.configuredDrivers).toEqual(new Set(['sqlite']));
    expect(cmd?.run?.verifies('default')).toBe(true);
    expect(cmd?.run?.verifies('other')).toBe(false);
    expect(cmd?.run?.create({} as never)).toBe(created);

    await runGoals(['create', 'do it'], async () => cmd);
    await loader.cleanup();
    expect(order).toEqual(['startGoal', 'whenIdle', 'release']);
  });

  it("the run face carries the executor's draftChecks, bound to it", async () => {
    const draftChecks = vi.fn(async function (this: unknown, _id: string) {
      return this === executor
        ? { ok: true as const, outcome: Promise.resolve('parked' as const) }
        : { ok: false as const, reason: 'unavailable' as const };
    });
    const executor = { canExecute: () => true, startGoal: vi.fn(), whenIdle: vi.fn(), draftChecks };
    const rt = fakeRuntime({
      store: { get: () => goal, create: vi.fn() },
      executor,
      review: { approveDraft: vi.fn() },
      dockerAvailable: async () => true,
      verification: { latestDraft: () => draft, getLock: () => lock, listEvidence: () => [] },
    });
    const cmd = await createGoalsLoader(deps(rt)).load();
    expect(await cmd?.run?.draftChecks?.('g1')).toMatchObject({ ok: true });
    expect(draftChecks).toHaveBeenCalledWith('g1');
    const bare = fakeRuntime({
      store: { get: () => goal, create: vi.fn() },
      executor: { canExecute: () => true, startGoal: vi.fn(), whenIdle: vi.fn() },
      review: { approveDraft: vi.fn() },
      dockerAvailable: async () => true,
      verification: { latestDraft: () => draft, getLock: () => lock, listEvidence: () => [] },
    });
    expect((await createGoalsLoader(deps(bare)).load())?.run?.draftChecks).toBeUndefined();
  });

  it('no executor on the loop: the run face is absent and verifies defaults to false', async () => {
    const rt = fakeRuntime({
      review: { approveDraft: vi.fn() },
      dockerAvailable: async () => true,
      verification: { latestDraft: () => draft, getLock: () => lock, listEvidence: () => [] },
    });
    const d = await createGoalsLoader(deps(rt)).load();
    expect(d && 'run' in d).toBe(false);
  });

  it('the run face defaults verifies to false and creatorSkipReason to null without a composed verifier', async () => {
    const rt = fakeRuntime({
      store: { get: () => goal, create: vi.fn() },
      executor: { canExecute: () => true, startGoal: vi.fn(), whenIdle: vi.fn() },
      review: { approveDraft: vi.fn() },
      dockerAvailable: async () => true,
      verification: { latestDraft: () => draft, getLock: () => lock, listEvidence: () => [] },
    });
    const cmd = await createGoalsLoader(deps(rt)).load();
    expect(cmd?.run?.verifies('default')).toBe(false);
    expect(cmd?.run?.creatorSkipReason?.({ origin: 'cli' })).toBeNull();
  });

  it('the run face asks the composed verifier for the skip reason', async () => {
    const creatorSkipReason = vi.fn(() => 'origin' as const);
    const rt = fakeRuntime({
      store: { get: () => goal, create: vi.fn() },
      executor: { canExecute: () => true, startGoal: vi.fn(), whenIdle: vi.fn() },
      review: { approveDraft: vi.fn() },
      dockerAvailable: async () => true,
      verification: { latestDraft: () => draft, getLock: () => lock, listEvidence: () => [] },
      composed: {
        evidence: { read: vi.fn() },
        configuredDrivers: () => new Set<string>(),
        verifies: () => true,
        creatorSkipReason,
      },
    });
    const cmd = await createGoalsLoader(deps(rt)).load();
    expect(cmd?.run?.creatorSkipReason?.({ origin: 'cli', maxAttempts: 1 })).toBe('origin');
    expect(creatorSkipReason).toHaveBeenCalledWith({ origin: 'cli', maxAttempts: 1 });
  });
});

// `--checks` is read by `readCapped` (goals-loader.ts): open, fstat the descriptor, read at most max+1 bytes.
// Pinned here on real files; a FIFO or device reports size 0 to stat, so only the fstat check refuses them.
describe('the --checks file reader', () => {
  async function reader() {
    const rt = fakeRuntime({
      store: { get: () => goal, create: vi.fn() },
      executor: { canExecute: () => true, startGoal: vi.fn(), whenIdle: vi.fn() },
      review: { approveDraft: vi.fn() },
      dockerAvailable: async () => true,
      verification: { latestDraft: () => draft, getLock: () => lock, listEvidence: () => [] },
    });
    const cmd = await createGoalsLoader(deps(rt)).load();
    const read = cmd?.run?.readFile;
    if (!read) throw new Error('no run face');
    return read;
  }
  const withDir = async (fn: (dir: string) => Promise<void>) => {
    const dir = mkdtempSync(join(tmpdir(), 'ethos-checks-'));
    try {
      await fn(dir);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  };

  it('reads a regular file, including one exactly at the cap', async () => {
    const read = await reader();
    await withDir(async (dir) => {
      writeFileSync(join(dir, 'ok.json'), '{"a":1}');
      expect(await read(join(dir, 'ok.json'), 1024)).toBe('{"a":1}');
      writeFileSync(join(dir, 'edge.json'), 'x'.repeat(1024));
      expect((await read(join(dir, 'edge.json'), 1024)).length).toBe(1024);
    });
  });

  it('refuses a file over the cap with INVALID_INPUT', async () => {
    const read = await reader();
    await withDir(async (dir) => {
      writeFileSync(join(dir, 'big.json'), 'x'.repeat(1025));
      await expect(read(join(dir, 'big.json'), 1024)).rejects.toMatchObject({
        code: 'INVALID_INPUT',
      });
    });
  });

  it('refuses a missing path with FILE_NOT_FOUND', async () => {
    const read = await reader();
    await withDir(async (dir) => {
      await expect(read(join(dir, 'nope.json'), 1024)).rejects.toMatchObject({
        code: 'FILE_NOT_FOUND',
      });
    });
  });

  it('refuses a directory, a FIFO and a device instead of reading them', async () => {
    const read = await reader();
    await withDir(async (dir) => {
      mkdirSync(join(dir, 'd'));
      execFileSync('mkfifo', [join(dir, 'pipe')]);
      for (const p of [join(dir, 'd'), join(dir, 'pipe'), '/dev/zero']) {
        await expect(read(p, 1024)).rejects.toMatchObject({ code: 'INVALID_INPUT' });
      }
    });
  });
});
