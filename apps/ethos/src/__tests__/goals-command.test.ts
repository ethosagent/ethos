import {
  EthosError,
  type ExecutableCheck,
  type Goal,
  type GoalCheckDraft,
  type GoalCheckLock,
  type VerifierSpec,
} from '@ethosagent/types';
import { canonicalJson, ReviewServiceError, sha256Hex } from '@ethosagent/wiring';
import { describe, expect, it, vi } from 'vitest';
import { type GoalsCommandDeps, runGoalsCommand } from '../commands/goals';
import { goalChecksExitCode } from '../lib/goal-checks';

const TEST_CHECK: ExecutableCheck = {
  id: 'migration-test',
  kind: 'test',
  description: 'migration adds the column',
  run: 'pnpm vitest run src/db/users.migration.test.ts',
  lockFiles: ['src/db/users.migration.test.ts'],
  report: 'junit',
  baseline: 'fail_to_pass',
};
const SQL_CHECK: ExecutableCheck = {
  id: 'column-exists',
  kind: 'sql',
  description: 'column exists',
  driver: 'postgres',
  // biome-ignore lint/suspicious/noTemplateCurlyInString: a secret reference, not a template
  dsn: '${secrets:STAGING_DSN}',
  query: "SELECT count(*) FROM information_schema.columns WHERE column_name='email_verified'",
  expect: { op: 'number', cmp: '==', value: 1 },
};
const FILE_CHECK: ExecutableCheck = {
  id: 'rollback-file',
  kind: 'file',
  description: 'down migration exists',
  path: 'migrations/down.sql',
  exists: true,
};

const spec = (...checks: ExecutableCheck[]): VerifierSpec => ({
  version: 1,
  checks,
  rubric: [
    {
      id: 'rollback-safe',
      description: 'The down migration drops only email_verified',
      weight: 1,
      evidence: ['diff'],
    },
  ],
  threshold: 0.8,
});

function draftOf(s: VerifierSpec, rev = 2): GoalCheckDraft {
  return {
    goalId: 'g_01',
    rev,
    spec: s,
    draftSha256: sha256Hex(canonicalJson(s)),
    draftedBy: 'agent',
    notes: null,
    createdAt: 1,
  };
}

const goal = {
  id: 'g_01',
  title: 'add email_verified to users',
  status: 'awaiting_approval',
} as unknown as Goal;

function setup(opts?: {
  draft?: GoalCheckDraft | null;
  approve?: () => Promise<GoalCheckLock>;
  reject?: () => Promise<Goal>;
  docker?: boolean;
}) {
  const draft =
    opts?.draft === undefined ? draftOf(spec(TEST_CHECK, SQL_CHECK, FILE_CHECK)) : opts.draft;
  const approveDraft = vi.fn(
    opts?.approve ??
      (async () =>
        ({
          payloadSha256: '4b7a'.padEnd(64, '0'),
          tier: 'T2',
          approvedVia: 'cli',
        }) as unknown as GoalCheckLock),
  );
  const rejectDraft = vi.fn(opts?.reject ?? (async () => goal));
  const lines: string[] = [];
  const errs: string[] = [];
  const deps: GoalsCommandDeps = {
    store: {
      get: (id) => (id === 'g_01' ? goal : null),
      latestDraft: () => draft,
      getLock: () => null,
    },
    review: { approveDraft, rejectDraft },
    dockerAvailable: async () => opts?.docker ?? true,
    out: (l) => lines.push(l),
    err: (l) => errs.push(l),
  };
  return { deps, lines, errs, approveDraft, rejectDraft, draft };
}

describe('ethos goals checks', () => {
  it('prints the goal header, the exact commands and the strength of each check', async () => {
    const { deps, lines } = setup();
    expect(await runGoalsCommand(['checks', 'g_01'], deps)).toBe(0);
    const text = lines.join('\n');
    expect(text).toContain('Goal g_01  "add email_verified to users"');
    expect(text).toContain('status: awaiting_approval');
    expect(text).toContain('tier: T2');
    expect(text).toContain('draft rev 2');
    expect(text).toContain('pnpm vitest run src/db/users.migration.test.ts');
    expect(text).toContain('locks: src/db/users.migration.test.ts');
    expect(text).toContain('fail_to_pass');
    expect(text).toContain(
      "SELECT count(*) FROM information_schema.columns WHERE column_name='email_verified'",
    );
    expect(text).toContain('${secrets:STAGING_DSN}');
    expect(text).toContain('migrations/down.sql');
    expect(text).toContain('R rollback-safe');
    expect(text).toMatch(/migration-test[\s\S]*strong/);
    expect(text).toMatch(/rollback-file[\s\S]*weak/);
  });

  it('warns up front when docker is unavailable', async () => {
    const { deps, lines } = setup({ docker: false });
    await runGoalsCommand(['checks', 'g_01'], deps);
    expect(lines.join('\n')).toContain('Docker is not available');
  });

  it('a goal with no draft is a not-found error (exit 1 via EthosError)', async () => {
    const { deps } = setup({ draft: null });
    await expect(runGoalsCommand(['checks', 'g_01'], deps)).rejects.toBeInstanceOf(EthosError);
  });

  it('a missing goal id is a usage error, not a raw Error', async () => {
    const { deps } = setup();
    await expect(runGoalsCommand(['checks'], deps)).rejects.toMatchObject({
      name: 'EthosError',
      code: 'INVALID_INPUT',
    });
  });
});

describe('ethos goals approve exit codes', () => {
  const approve = (extra: string[] = [], over?: Parameters<typeof setup>[0]) => {
    const s = setup(over);
    const sha = (s.draft?.draftSha256 ?? '').slice(0, 4);
    return {
      ...s,
      run: () => runGoalsCommand(['approve', 'g_01', '--rev', '2', '--sha', sha, ...extra], s.deps),
    };
  };

  it('0 on success, as operator via cli, bound to the full draft hash', async () => {
    const s = approve(['--ack-weak']);
    expect(await s.run()).toBe(0);
    expect(s.approveDraft).toHaveBeenCalledWith({
      goalId: 'g_01',
      rev: 2,
      draftSha256: s.draft?.draftSha256,
      actor: 'cli',
      via: 'cli',
      operator: true,
      acknowledgeWeak: true,
    });
    expect(s.lines.join('\n')).toContain('Locked 4b7a');
    expect(s.lines.join('\n')).toContain('T2, cli');
  });

  it.each([
    ['conflict', 2],
    ['bad_state', 2],
    ['lock_mismatch', 2],
    ['resume_failed', 2],
    ['forbidden', 3],
    ['weak_spec', 4],
  ] as const)('%s exits %i', async (code, exit) => {
    const s = approve([], {
      approve: async () => {
        throw new ReviewServiceError(code, `refused: ${code}`);
      },
    });
    expect(await s.run()).toBe(exit);
    expect(s.errs.join('\n')).toContain(`refused: ${code}`);
    expect(goalChecksExitCode(code)).toBe(exit);
  });

  it('weak without --ack-weak is exit 4 and never claims success', async () => {
    const s = approve([], {
      approve: async () => {
        throw new ReviewServiceError('weak_spec', 'the spec has no strong check');
      },
    });
    expect(await s.run()).toBe(4);
    expect(s.approveDraft).toHaveBeenCalledWith(
      expect.objectContaining({ acknowledgeWeak: false }),
    );
    expect(s.lines.join('\n')).not.toContain('Locked');
  });

  it('a stale sha or rev is exit 2 and the service is never asked', async () => {
    const s = setup();
    expect(await runGoalsCommand(['approve', 'g_01', '--rev', '2', '--sha', 'dead'], s.deps)).toBe(
      2,
    );
    expect(
      await runGoalsCommand(
        ['approve', 'g_01', '--rev', '1', '--sha', (s.draft?.draftSha256 ?? '').slice(0, 8)],
        s.deps,
      ),
    ).toBe(2);
    expect(s.approveDraft).not.toHaveBeenCalled();
    expect(s.errs.join('\n')).toContain('changed');
  });

  it('refuses a missing or too-short sha as bad input', async () => {
    const s = setup();
    await expect(runGoalsCommand(['approve', 'g_01'], s.deps)).rejects.toMatchObject({
      code: 'INVALID_INPUT',
    });
    await expect(runGoalsCommand(['approve', 'g_01', '--sha', 'ab'], s.deps)).rejects.toMatchObject(
      { code: 'INVALID_INPUT' },
    );
  });
});

describe('ethos goals reject', () => {
  it('cancels by default and runs unverified with --unverified', async () => {
    const s = setup();
    expect(await runGoalsCommand(['reject', 'g_01', '--reason', 'too weak'], s.deps)).toBe(0);
    expect(s.rejectDraft).toHaveBeenLastCalledWith({
      goalId: 'g_01',
      reason: 'too weak',
      runUnverified: false,
      actor: 'cli',
      via: 'cli',
    });
    await runGoalsCommand(['reject', 'g_01', '--unverified'], s.deps);
    expect(s.rejectDraft).toHaveBeenLastCalledWith(
      expect.objectContaining({ runUnverified: true }),
    );
  });

  it('maps a refusal to its exit code', async () => {
    const s = setup({
      reject: async () => {
        throw new ReviewServiceError('bad_state', 'no longer awaiting approval');
      },
    });
    expect(await runGoalsCommand(['reject', 'g_01'], s.deps)).toBe(2);
  });
});

it('an unknown subcommand is a usage error', async () => {
  const s = setup();
  await expect(runGoalsCommand(['frobnicate'], s.deps)).rejects.toMatchObject({
    code: 'INVALID_INPUT',
  });
});
