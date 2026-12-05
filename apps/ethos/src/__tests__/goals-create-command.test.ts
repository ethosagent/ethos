import { EthosError, type Goal } from '@ethosagent/types';
import { describe, expect, it, vi } from 'vitest';
import { type GoalsCommandDeps, runGoalsCommand } from '../commands/goals';

// `ethos goals create`: a creator spec (--checks) goes through checkCreatorSpec before any row is written, and
// the goal runs in the foreground (create -> startGoal -> whenIdle) because this process is released right after.

const SPEC = {
  version: 1,
  checks: [
    {
      id: 'unit',
      kind: 'command',
      description: 'echo prints ok',
      run: 'echo ok',
      stdout: { op: 'contains', value: 'ok' },
    },
  ],
  rubric: [],
};

type Run = NonNullable<GoalsCommandDeps['run']>;

function setup(
  over: Partial<Run> & { endStatus?: Goal['status']; level?: Goal['verificationLevel'] } = {},
) {
  const calls: string[] = [];
  const out: string[] = [];
  const goals = new Map<string, Goal>();
  const { endStatus = 'completed', level = 'verified', ...runOver } = over;
  const create = vi.fn<Run['create']>((input) => {
    calls.push('create');
    const g = {
      id: 'g_new',
      title: input.title,
      goalText: input.goalText,
      status: 'running',
      verificationLevel: null,
    } as unknown as Goal;
    goals.set(g.id, g);
    return g;
  });
  const run: Run = {
    personalityId: 'eng',
    configuredDrivers: new Set(),
    verifies: () => true,
    canExecute: () => true,
    create,
    startGoal: vi.fn(async (id: string) => {
      calls.push('startGoal');
      const g = goals.get(id);
      if (g) goals.set(id, { ...g, status: endStatus, verificationLevel: level });
    }),
    whenIdle: vi.fn(async () => {
      calls.push('whenIdle');
    }),
    readFile: vi.fn(async () => JSON.stringify(SPEC)),
    ...runOver,
  };
  const deps = {
    store: { get: (id: string) => goals.get(id) ?? null },
    review: {},
    dockerAvailable: async () => true,
    out: (l: string) => out.push(l),
    err: () => {},
    run,
  } as unknown as GoalsCommandDeps;
  return { deps, run, create, out, calls };
}

describe('ethos goals create', () => {
  it('create runs the goal in the foreground and prints its final status', async () => {
    const { deps, calls, out } = setup();
    const code = await runGoalsCommand(['create', 'fix the build'], deps);
    expect(code).toBe(0);
    expect(calls).toEqual(['create', 'startGoal', 'whenIdle']);
    expect(out[0]).toBe('Goal created: g_new');
    expect(out.join('\n')).toMatch(/completed/);
    expect(out.join('\n')).toMatch(/verified/);
  });

  it('create --checks reads, validates and saves a creator spec', async () => {
    const { deps, run, create } = setup();
    await runGoalsCommand(['create', 'fix it', '--checks', 'checks.json'], deps);
    expect(run.readFile).toHaveBeenCalledWith('checks.json', 256 * 1024);
    const input = create.mock.calls[0]?.[0];
    expect(input?.verifierSpec?.checks[0]).toMatchObject({
      id: 'unit',
      timeoutSec: expect.any(Number),
    });
    expect(input?.verify).toBeUndefined();
    expect(input?.origin).toBe('cli');
  });

  it('create --checks refuses a file over 256 KiB without parsing it', async () => {
    const { deps, create } = setup({ readFile: async () => '{'.repeat(256 * 1024 + 1) });
    const err = await runGoalsCommand(['create', 'x', '--checks', 'big.json'], deps).catch(
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(EthosError);
    expect(err).toMatchObject({ code: 'INVALID_INPUT' });
    expect(String((err as EthosError).cause)).toMatch(/256 KiB/);
    expect(create).not.toHaveBeenCalled();
  });

  it('create --checks refuses invalid JSON and an invalid spec with INVALID_INPUT, and creates nothing', async () => {
    const notJson = setup({ readFile: async () => '{nope' });
    await expect(
      runGoalsCommand(['create', 'x', '--checks', 'a.json'], notJson.deps),
    ).rejects.toMatchObject({ code: 'INVALID_INPUT' });
    expect(notJson.create).not.toHaveBeenCalled();

    const bad = {
      version: 1,
      checks: [
        { id: 's1', kind: 'sql', description: 'd', driver: 'sqlite', dsn: 'postgres://u:p@h/db' },
      ],
      rubric: [],
    };
    const invalid = setup({ readFile: async () => JSON.stringify(bad) });
    const err = await runGoalsCommand(['create', 'x', '--checks', 'a.json'], invalid.deps).catch(
      (e: unknown) => e,
    );
    expect(err).toMatchObject({ code: 'INVALID_INPUT' });
    expect(String((err as EthosError).cause)).toMatch(/checks\[0\]/);
    expect(invalid.create).not.toHaveBeenCalled();
  });

  it('create --checks lists at most 10 issues, joined by "; " on one line (M9)', async () => {
    const bad = {
      version: 1,
      checks: [
        // An issue path that carries a newline: the CLI prints one line per refusal.
        { id: 'c0', kind: 'command', description: 'd', run: 'true', env: { 'BAD\nNAME': 'v' } },
        ...Array.from({ length: 11 }, (_, i) => ({
          id: `s${i}`,
          kind: 'sql',
          description: 'd',
          driver: 'sqlite',
          dsn: 'postgres://u:p@h/db',
        })),
      ],
      rubric: [],
    };
    const { deps } = setup({ readFile: async () => JSON.stringify(bad) });
    const err = await runGoalsCommand(['create', 'x', '--checks', 'a.json'], deps).catch(
      (e: unknown) => e,
    );
    const cause = String((err as EthosError).cause);
    const issues = cause.slice(cause.indexOf(': ') + 2);
    expect(issues).not.toContain('\n');
    expect(issues.split('; ')).toHaveLength(10);
  });

  it('create --checks with the verifier off is NOT_CONFIGURED', async () => {
    const { deps, create } = setup({ verifies: () => false });
    await expect(
      runGoalsCommand(['create', 'x', '--checks', 'a.json'], deps),
    ).rejects.toMatchObject({ code: 'NOT_CONFIGURED' });
    expect(create).not.toHaveBeenCalled();
  });

  it('create --checks is refused when the goal would skip verification, and creates nothing', async () => {
    const creatorSkipReason = vi.fn((): 'small' | 'origin' | null => 'small');
    const { deps, create } = setup({ creatorSkipReason });
    const err = await runGoalsCommand(
      ['create', 'x', '--checks', 'a.json', '--max-attempts', '1', '--max-cost', '0.1'],
      deps,
    ).catch((e: unknown) => e);
    expect(err).toMatchObject({ code: 'INVALID_INPUT' });
    expect(String((err as EthosError).cause)).toMatch(/small/);
    expect(creatorSkipReason).toHaveBeenCalledWith({
      origin: 'cli',
      maxAttempts: 1,
      maxCostUsd: 0.1,
    });
    expect(create).not.toHaveBeenCalled();
  });

  it('a repeated --checks, --max-attempts or --max-cost is refused, not first-wins', async () => {
    for (const argv of [
      ['create', 'x', '--checks', 'a.json', '--checks', 'b.json'],
      ['create', 'x', '--max-attempts', '2', '--max-attempts', '3'],
      ['create', 'x', '--max-cost', '1', '--max-cost', '2'],
    ]) {
      const { deps, create } = setup();
      await expect(runGoalsCommand(argv, deps)).rejects.toMatchObject({ code: 'INVALID_INPUT' });
      expect(create).not.toHaveBeenCalled();
    }
  });

  it('create --quick sets verify:false', async () => {
    const { deps, create } = setup();
    await runGoalsCommand(['create', 'quick one', '--quick'], deps);
    expect(create.mock.calls[0]?.[0]).toMatchObject({ verify: false });
  });

  it('create --quick --checks is refused', async () => {
    const { deps, create } = setup();
    await expect(
      runGoalsCommand(['create', 'x', '--quick', '--checks', 'a.json'], deps),
    ).rejects.toMatchObject({ code: 'INVALID_INPUT' });
    expect(create).not.toHaveBeenCalled();
  });

  it('create without an executor is NOT_CONFIGURED, and nothing is written', async () => {
    const off = setup({ canExecute: () => false });
    await expect(runGoalsCommand(['create', 'x'], off.deps)).rejects.toMatchObject({
      code: 'NOT_CONFIGURED',
    });
    expect(off.create).not.toHaveBeenCalled();

    const { deps } = setup();
    const { run: _run, ...noRun } = deps;
    await expect(runGoalsCommand(['create', 'x'], noRun as GoalsCommandDeps)).rejects.toMatchObject(
      { code: 'NOT_CONFIGURED' },
    );
  });

  it('a parked goal prints the checks command', async () => {
    const { deps, out } = setup({ endStatus: 'awaiting_approval', level: null });
    expect(await runGoalsCommand(['create', 'x'], deps)).toBe(0);
    expect(out.join('\n')).toContain('ethos goals checks g_new');
  });

  it('a goal waiting for review prints the review command, and a failed goal exits 1', async () => {
    const review = setup({ endStatus: 'needs_review', level: null });
    await runGoalsCommand(['create', 'x'], review.deps);
    expect(review.out.join('\n')).toContain('ethos goals review g_new');

    const failed = setup({ endStatus: 'failed', level: null });
    expect(await runGoalsCommand(['create', 'x'], failed.deps)).toBe(1);
  });

  it('--json prints the id, status and verification level', async () => {
    const { deps, out } = setup();
    await runGoalsCommand(['create', 'x', '--json'], deps);
    expect(JSON.parse(out.at(-1) ?? '')).toEqual({
      ok: true,
      goal: { id: 'g_new', status: 'completed', verificationLevel: 'verified' },
    });
  });

  it('prints the goal title through oneLine, never raw', async () => {
    const { deps, out } = setup({ endStatus: 'needs_review', level: null });
    await runGoalsCommand(['create', 'a\u001b[31mred\nforged line'], deps);
    expect(out.join('\n')).not.toContain('\u001b');
  });

  it('refuses missing text, a bad --max-attempts and a bad --max-cost', async () => {
    const { deps, create } = setup();
    for (const argv of [
      ['create'],
      ['create', '--quick'],
      ['create', 'x', '--max-attempts', '0'],
      ['create', 'x', '--max-attempts', '1.5'],
      ['create', 'x', '--max-cost', '-1'],
      ['create', 'x', '--max-cost', 'abc'],
      ['create', 'x', 'y'],
      ['create', 'x', '--bogus'],
    ]) {
      await expect(runGoalsCommand(argv, deps)).rejects.toMatchObject({ code: 'INVALID_INPUT' });
    }
    expect(create).not.toHaveBeenCalled();
  });

  it('passes the limits to the store', async () => {
    const { deps, create } = setup();
    await runGoalsCommand(['create', 'x', '--max-attempts', '2', '--max-cost', '1.5'], deps);
    expect(create.mock.calls[0]?.[0]).toMatchObject({ maxAttempts: 2, maxCostUsd: 1.5 });
  });
});
