import { describe, expect, it, vi } from 'vitest';
import {
  composedStatus,
  InMemoryGoalStore,
  recordingExecutor,
} from '../services/__tests__/in-memory-goals';
import { type GoalsBackend, GoalsService } from '../services/goals.service';

// GAPS-1: the web create form can carry `verifierSpec` (a creator spec, validated by checkCreatorSpec
// before any row is written) and `verify: false`.

const SPEC = {
  version: 1 as const,
  checks: [
    {
      id: 'unit',
      kind: 'command' as const,
      description: 'echo prints ok',
      run: 'echo ok',
      stdout: { op: 'contains' as const, value: 'ok' },
    },
  ],
  rubric: [],
  threshold: 0.8,
};

function setup(over: { composed?: Partial<NonNullable<GoalsBackend['composed']>> | null } = {}) {
  const store = new InMemoryGoalStore();
  const executor = recordingExecutor({ canExecute: true });
  const create = vi.spyOn(store, 'create');
  const composed =
    over.composed === null
      ? undefined
      : {
          ...composedStatus,
          configuredDrivers: () => new Set<string>(),
          verifies: () => true,
          ...over.composed,
        };
  const service = new GoalsService({
    goals: { store, executor, ...(composed ? { composed } : {}) },
  });
  return { store, executor, service, create };
}

const base = { personalityId: 'p', goalText: 'ship it' };

describe('GoalsService.create with a creator spec', () => {
  it('create with verifierSpec saves a creator draft and starts the goal', async () => {
    const { service, create, executor } = setup();
    const { goal } = await service.create({ ...base, verifierSpec: SPEC });
    // store.create saves `verifierSpec` as draft rev 1, draftedBy 'creator' (goal-store index.ts create).
    // The saved spec is validateCheckSpec's normalised output (defaults filled), not the raw input.
    expect(create).toHaveBeenCalledWith(
      expect.objectContaining({
        verifierSpec: expect.objectContaining({
          checks: [expect.objectContaining({ id: 'unit', timeoutSec: expect.any(Number) })],
        }),
      }),
    );
    expect(create.mock.calls[0]?.[0]).not.toHaveProperty('acceptanceCriteria');
    expect(executor.started).toEqual([goal.id]);
  });

  it('create with verifierSpec is refused when the backend has no verifier', async () => {
    const { service, store, executor } = setup({ composed: null });
    await expect(service.create({ ...base, verifierSpec: SPEC })).rejects.toMatchObject({
      code: 'FORBIDDEN',
    });
    expect(store.list()).toEqual([]);
    expect(executor.started).toEqual([]);
  });

  it('create with verifierSpec is refused for a personality the verifier skips', async () => {
    const { service, store } = setup({ composed: { verifies: () => false } });
    await expect(service.create({ ...base, verifierSpec: SPEC })).rejects.toMatchObject({
      code: 'FORBIDDEN',
    });
    expect(store.list()).toEqual([]);
  });

  it('create with verifierSpec is refused when the goal would skip verification', async () => {
    const creatorSkipReason = vi.fn((): 'small' | 'origin' | null => 'small');
    const { service, store, executor } = setup({ composed: { creatorSkipReason } });
    await expect(
      service.create({ ...base, verifierSpec: SPEC, maxAttempts: 1, maxCostUsd: 0.1 }),
    ).rejects.toMatchObject({ code: 'INVALID_INPUT', cause: expect.stringContaining('small') });
    expect(creatorSkipReason).toHaveBeenCalledWith({
      origin: 'web',
      maxAttempts: 1,
      maxCostUsd: 0.1,
    });
    expect(store.list()).toEqual([]);
    expect(executor.started).toEqual([]);
  });

  it('create with verifierSpec and acceptanceCriteria is refused', async () => {
    const { service, store } = setup();
    await expect(
      service.create({
        ...base,
        verifierSpec: SPEC,
        acceptanceCriteria: { checks: [{ description: 'x' }] },
      }),
    ).rejects.toMatchObject({ code: 'INVALID_INPUT' });
    expect(store.list()).toEqual([]);
  });

  it('create with verifierSpec and verify:false is refused', async () => {
    const { service, store } = setup();
    await expect(
      service.create({ ...base, verifierSpec: SPEC, verify: false }),
    ).rejects.toMatchObject({ code: 'INVALID_INPUT' });
    expect(store.list()).toEqual([]);
  });

  it('create refuses an invalid spec with its issues', async () => {
    const { service, store, create } = setup();
    const bad = {
      ...SPEC,
      checks: [
        { id: 's1', kind: 'sql', description: 'd', driver: 'sqlite', dsn: 'postgres://u:p@h/db' },
      ],
    };
    const err = await service
      .create({ ...base, verifierSpec: bad as never })
      .catch((e: unknown) => e);
    expect(err).toMatchObject({ code: 'INVALID_INPUT' });
    expect(String((err as { cause?: unknown }).cause)).toMatch(/checks\[0\]/);
    expect(store.list()).toEqual([]);
    expect(create).not.toHaveBeenCalled();
  });
});

describe('GoalsService.create issue listing', () => {
  it('create lists at most 5 issues, joined by "; " (M9)', async () => {
    const { service } = setup();
    const bad = {
      ...SPEC,
      checks: Array.from({ length: 12 }, (_, i) => ({
        id: `s${i}`,
        kind: 'sql' as const,
        description: 'd',
        driver: 'sqlite',
        dsn: 'postgres://u:p@h/db',
      })),
    };
    const err = await service
      .create({ ...base, verifierSpec: bad as never })
      .catch((e: unknown) => e);
    const cause = String((err as { cause?: unknown }).cause);
    expect(cause.slice(cause.indexOf(': ', cause.indexOf('invalid')) + 2).split('; ')).toHaveLength(
      5,
    );
  });
});

describe('GoalsService.create verify and settings', () => {
  it('create stores verify:false', async () => {
    const { service, create } = setup();
    await service.create({ ...base, verify: false });
    expect(create).toHaveBeenCalledWith(expect.objectContaining({ verify: false }));
  });

  it('settings reports the verifier mode', async () => {
    expect((await setup({ composed: null }).service.settings()).verifierMode).toBe('off');
    expect((await setup().service.settings()).verifierMode).toBe('optional');
    expect((await setup({ composed: { mode: 'required' } }).service.settings()).verifierMode).toBe(
      'required',
    );
  });
});
