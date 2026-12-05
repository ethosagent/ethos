import { call } from '@orpc/server';
import { describe, expect, it, vi } from 'vitest';
import type { RpcContext } from '../rpc/context';
import { goalsRouter } from '../rpc/goals';
import { InMemoryGoalStore, recordingExecutor } from '../services/__tests__/in-memory-goals';
import { type GoalsBackend, GoalsService } from '../services/goals.service';

// `goals.checks.draft` (task GAPS-2, D13): the web "Draft checks" action asks the executor of the goal's OWN backend
// (the runner, not named here: Law 5) to run the planning turn with drafting.

function setup() {
  const store = new InMemoryGoalStore();
  const goal = store.create({
    userId: 'u',
    personalityId: 'team-p',
    origin: 'web',
    title: 't',
    goalText: 'g',
  });
  return { store, goal };
}

describe('GoalsService.draftChecks', () => {
  it("draftChecks forwards to the executor of the goal's own backend", async () => {
    const { store, goal } = setup();
    const mainDraft = vi.fn(async () => ({
      ok: true as const,
      outcome: Promise.resolve('parked' as const),
    }));
    const teamDraft = vi.fn(async () => ({ ok: false as const, reason: 'locked' as const }));
    const main: GoalsBackend = {
      store,
      executor: { ...recordingExecutor({ canExecute: true }), draftChecks: mainDraft },
    };
    const team: GoalsBackend = {
      store,
      executor: { ...recordingExecutor({ canExecute: true }), draftChecks: teamDraft },
    };
    const service = new GoalsService({
      goals: main,
      goalsFor: async (p) => (p === 'team-p' ? team : undefined),
    });
    expect(await service.draftChecks(goal.id)).toEqual({ ok: false, reason: 'locked' });
    expect(teamDraft).toHaveBeenCalledWith(goal.id);
    expect(mainDraft).not.toHaveBeenCalled();
  });

  it('draftChecks answers before the planning turn ends, and a failing turn is not an unhandled rejection (I1)', async () => {
    const { store, goal } = setup();
    let settle: (o: 'parked') => void = () => {};
    const outcome = new Promise<'parked'>((resolve) => {
      settle = resolve;
    });
    const draftChecks = vi.fn(async () => ({ ok: true as const, outcome }));
    const service = new GoalsService({
      goals: { store, executor: { ...recordingExecutor({ canExecute: true }), draftChecks } },
    });
    // Resolves while the turn is still pending: awaiting the outcome would hang here.
    expect(await service.draftChecks(goal.id)).toEqual({ ok: true });
    settle('parked');

    const unhandled: unknown[] = [];
    const onUnhandled = (e: unknown) => unhandled.push(e);
    process.on('unhandledRejection', onUnhandled);
    const failing = vi.fn(async () => ({
      ok: true as const,
      outcome: Promise.reject<'parked'>(new Error('SQLITE_BUSY')),
    }));
    const svc = new GoalsService({
      goals: {
        store,
        executor: { ...recordingExecutor({ canExecute: true }), draftChecks: failing },
      },
    });
    expect(await svc.draftChecks(goal.id)).toEqual({ ok: true });
    await new Promise((r) => setTimeout(r, 20));
    process.off('unhandledRejection', onUnhandled);
    expect(unhandled).toEqual([]);
  });

  it('draftChecks without the executor member answers ok:false unavailable', async () => {
    const { store, goal } = setup();
    const service = new GoalsService({
      goals: { store, executor: recordingExecutor({ canExecute: true }) },
    });
    expect(await service.draftChecks(goal.id)).toEqual({ ok: false, reason: 'unavailable' });
  });

  it('draftChecks on a server that cannot execute goals is NOT_CONFIGURED', async () => {
    const { store, goal } = setup();
    const service = new GoalsService({
      goals: { store, executor: recordingExecutor({ canExecute: false }) },
    });
    await expect(service.draftChecks(goal.id)).rejects.toMatchObject({ code: 'NOT_CONFIGURED' });
  });
});

describe('goals.checks.draft route', () => {
  it('the handler returns what the service answers, for the id it was given', async () => {
    const draftChecks = vi.fn(async (_id: string) => ({
      ok: false as const,
      reason: 'locked' as const,
    }));
    const context = { goals: { draftChecks } } as unknown as RpcContext;
    expect(await call(goalsRouter.checks.draft, { id: 'g_7' }, { context })).toEqual({
      ok: false,
      reason: 'locked',
    });
    expect(draftChecks).toHaveBeenCalledWith('g_7');
  });
});
