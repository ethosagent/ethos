import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ReviewGoalStore } from '@ethosagent/goal-store/review';
import { InMemoryStorage } from '@ethosagent/storage-fs';
import { createGoalHistory } from '@ethosagent/wiring';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { runGoalsCommand } from '../commands/goals';
import { createGoalsLoader, type GoalsLoaderDeps } from '../commands/goals-loader';

// P29: with `goals.verifier.mode: off` wiring composes no verifier, only `history` (packages/wiring/src/
// goal-history.ts). `ethos goals evidence` and `ethos goals reopen` must still work for a past goal.

let dataDir: string;
beforeEach(async () => {
  dataDir = await mkdtemp(join(tmpdir(), 'ethos-goals-history-'));
});
afterEach(() => rm(dataDir, { recursive: true, force: true }));

describe('mode off: past goals keep evidence and reopen', () => {
  it('lists the evidence, prints a blob, and records a reopen through the loader', async () => {
    const store = new ReviewGoalStore(':memory:');
    const history = createGoalHistory({
      dataDir,
      storage: new InMemoryStorage(),
      goalStore: store,
    });
    const g = store.create({
      userId: 'u',
      personalityId: 'p',
      origin: 'cli',
      title: 'ship it',
      goalText: 'x',
    });
    store.updateStatus(g.id, 'completed');
    const row = await history.evidence.put({
      goalId: g.id,
      attemptN: 1,
      criterionId: 'build',
      kind: 'check_stdout',
      producer: 'runner',
      mime: 'text/plain',
      text: 'old stdout',
    });
    const runtime = {
      // The shape wiring hands out at mode off: a store and `history`, nothing else.
      goals: { store, history },
      dispose: vi.fn(async () => {}),
      drain: vi.fn(async () => {}),
      loop: {},
    };
    const lines: string[] = [];
    const loader = createGoalsLoader({
      loadConfig: async () => ({}) as never,
      createLoop: (async () => runtime) as unknown as GoalsLoaderDeps['createLoop'],
      gate: () => () => {},
      release: async () => {},
      out: (l) => lines.push(l),
      err: (l) => lines.push(l),
    });
    const deps = await loader.load();
    expect(deps).not.toBeNull();
    if (!deps) return;

    expect(await runGoalsCommand(['evidence', g.id], deps)).toBe(0);
    expect(lines.join('\n')).toContain(`Goal ${g.id}`);
    lines.length = 0;
    expect(await runGoalsCommand(['evidence', g.id, row.id], deps)).toBe(0);
    expect(lines.join('\n')).toContain('old stdout');
    lines.length = 0;

    expect(await runGoalsCommand(['reopen', g.id, '--reason', 'tests were skipped'], deps)).toBe(0);
    expect(store.listReviews(g.id).map((r) => [r.kind, r.note, r.via])).toEqual([
      ['reopen', 'tests were skipped', 'cli'],
    ]);
  });
});
