import type { Goal, GoalStatus } from '@ethosagent/types';
import { describe, expect, it, vi } from 'vitest';
import { type GoalsCommandDeps, runGoalsCommand } from '../commands/goals';

// ethos goals evidence prune [--older-than <days>] [--dry-run]: CLI-run, never automatic (mirrors `ethos cas gc`).
// The byte and row work is EvidenceStore.prune (extensions/goal-verifier, evidence-store.test.ts pins shared
// hashes, lock payload and baseline); these tests pin what the COMMAND decides: which goals, which age, dry run.

const DAY = 86_400_000;
const goal = (id: string, status: GoalStatus) => ({ id, status }) as Goal;
const GOALS = [
  goal('g_done', 'completed'),
  goal('g_ex', 'exhausted'),
  goal('g_fail', 'failed'),
  goal('g_can', 'cancelled'),
  goal('g_run', 'running'),
  goal('g_rev', 'needs_review'),
  goal('g_appr', 'awaiting_approval'),
  goal('g_int', 'interrupted'),
];

function setup(over: { retentionDays?: number | null } = {}) {
  const lines: string[] = [];
  const run = vi.fn(async (_i: { goalIds: string[]; olderThanMs: number; dryRun: boolean }) => ({
    purged: 5,
    keptShared: 2,
    blobsRemoved: 3,
    bytesFreed: 2048,
  }));
  const deps = {
    store: { get: () => null } as never,
    review: {} as never,
    dockerAvailable: async () => true,
    ...(over.retentionDays === null
      ? {}
      : { evidencePrune: { retentionDays: over.retentionDays ?? 180, goals: () => GOALS, run } }),
    out: (l: string) => lines.push(l),
    err: () => {},
  } satisfies GoalsCommandDeps;
  return { deps, lines, run };
}

describe('ethos goals evidence prune', () => {
  it('prunes terminal goals only, older than the configured retention by default', async () => {
    const { deps, lines, run } = setup();
    expect(await runGoalsCommand(['evidence', 'prune'], deps)).toBe(0);
    expect(run).toHaveBeenCalledTimes(1);
    const arg = run.mock.calls[0]?.[0];
    if (!arg) throw new Error('prune was not called');
    expect([...arg.goalIds].sort()).toEqual(['g_can', 'g_done', 'g_ex', 'g_fail']);
    expect(arg.olderThanMs).toBe(180 * DAY);
    expect(arg.dryRun).toBe(false);
    const text = lines.join('\n');
    expect(text).toContain('4 terminal goals');
    expect(text).toContain('older than 180 days');
    expect(text).toMatch(/5 evidence rows purged/);
    expect(text).toMatch(/3 blobs deleted/);
    expect(text).toMatch(/2 kept: still referenced/);
  });

  it('--older-than overrides the retention', async () => {
    const { deps, run } = setup({ retentionDays: 90 });
    await runGoalsCommand(['evidence', 'prune', '--older-than', '7'], deps);
    expect(run.mock.calls[0]?.[0].olderThanMs).toBe(7 * DAY);
  });

  it('--dry-run is passed through and the output says nothing changed', async () => {
    const { deps, lines, run } = setup();
    expect(await runGoalsCommand(['evidence', 'prune', '--dry-run'], deps)).toBe(0);
    expect(run.mock.calls[0]?.[0].dryRun).toBe(true);
    expect(lines.join('\n')).toMatch(/Dry run: nothing was changed/);
    expect(lines.join('\n')).toMatch(/would purge 5 evidence rows/);
  });

  it('--json prints the counts', async () => {
    const { deps, lines } = setup();
    await runGoalsCommand(['evidence', 'prune', '--json'], deps);
    expect(JSON.parse(lines.join('\n'))).toEqual({
      ok: true,
      dryRun: false,
      goals: 4,
      olderThanDays: 180,
      purged: 5,
      keptShared: 2,
      blobsRemoved: 3,
      bytesFreed: 2048,
    });
  });

  it.each([
    [['evidence', 'prune', '--older-than', '0']],
    [['evidence', 'prune', '--older-than', 'x']],
    [['evidence', 'prune', '--older-than', '1.5']],
    [['evidence', 'prune', '--older-than']],
    [['evidence', 'prune', 'g_done']],
    [['evidence', 'prune', '--bogus']],
  ])('refuses bad input %j with an EthosError and prunes nothing', async (argv) => {
    const { deps, run } = setup();
    await expect(runGoalsCommand(argv, deps)).rejects.toMatchObject({ code: 'INVALID_INPUT' });
    expect(run).not.toHaveBeenCalled();
  });

  it('without an evidence store it is NOT_CONFIGURED', async () => {
    const { deps } = setup({ retentionDays: null });
    await expect(runGoalsCommand(['evidence', 'prune'], deps)).rejects.toMatchObject({
      code: 'NOT_CONFIGURED',
    });
  });
});
