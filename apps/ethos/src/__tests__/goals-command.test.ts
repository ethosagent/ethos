import {
  EthosError,
  type ExecutableCheck,
  type Goal,
  type GoalCheckDraft,
  type GoalCheckLock,
  type VerifierSpec,
} from '@ethosagent/types';
import { canonicalJson, ReviewServiceError, sha256Hex } from '@ethosagent/wiring';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { type GoalsCommandDeps, runGoals, runGoalsCommand } from '../commands/goals';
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
  alreadyPassing?: readonly string[];
  hostRunning?: () => boolean;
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
      getAttempts: () => [],
      getEvents: () => [],
      listEvidence: () => [],
    },
    review: {
      approveDraft,
      rejectDraft,
      decideReview: vi.fn(),
      markReviewStarted: vi.fn(),
      reopen: vi.fn(),
    },
    dockerAvailable: async () => opts?.docker ?? true,
    ...(opts?.alreadyPassing ? { alreadyPassing: () => opts.alreadyPassing ?? [] } : {}),
    ...(opts?.hostRunning ? { hostRunning: opts.hostRunning } : {}),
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

  // One test per T2 trigger (classifyTier): the approver must see it in the CLI output.
  describe('shows every field that makes a check T2', () => {
    const render = async (c: ExecutableCheck) => {
      const s = setup({ draft: draftOf(spec(c)) });
      await runGoalsCommand(['checks', 'g_01'], s.deps);
      return s.lines.join('\n');
    };

    it('command env secret reference', async () => {
      // biome-ignore lint/suspicious/noTemplateCurlyInString: a secret reference
      const t = await render({
        id: 'c',
        kind: 'command',
        description: 'd',
        run: 'node x.js',
        env: { TOKEN: '${secrets:PROD_TOKEN}' },
      });
      // biome-ignore lint/suspicious/noTemplateCurlyInString: a secret reference
      expect(t).toContain('env TOKEN=${secrets:PROD_TOKEN}');
    });

    it('http headers, body and private network', async () => {
      const t = await render({
        id: 'h',
        kind: 'http',
        description: 'd',
        method: 'POST',
        url: 'http://10.0.0.5/x',
        // biome-ignore lint/suspicious/noTemplateCurlyInString: a secret reference
        headers: { Authorization: '${secrets:API}' },
        body: '{"a":1}',
        expectStatus: 200,
        allowPrivateNetwork: true,
      });
      // biome-ignore lint/suspicious/noTemplateCurlyInString: a secret reference
      expect(t).toContain('header Authorization: ${secrets:API}');
      expect(t).toContain('body {"a":1}');
      expect(t).toContain('private network allowed');
    });

    it('timeout and read-only workspace', async () => {
      const t = await render({
        id: 'c',
        kind: 'command',
        description: 'd',
        run: 'x',
        timeoutSec: 900,
        workspace: 'readonly',
      });
      expect(t).toContain('timeout 900s');
      expect(t).toContain('workspace: readonly');
    });

    it('required tests and file content', async () => {
      const t1 = await render({
        ...TEST_CHECK,
        requiredTests: ['adds the column'],
      } as ExecutableCheck);
      expect(t1).toContain('requires: adds the column');
      const t2 = await render({
        ...FILE_CHECK,
        content: { op: 'contains', value: 'DROP' },
      } as ExecutableCheck);
      expect(t2).toContain('content contains "DROP"');
    });
  });

  describe('warnings', () => {
    it('a spec with no strong check warns and says --ack-weak is needed', async () => {
      const { deps, lines } = setup({ draft: draftOf(spec(FILE_CHECK)) });
      await runGoalsCommand(['checks', 'g_01'], deps);
      expect(lines.join('\n')).toContain('--ack-weak');
    });

    it('a strong spec does not warn about weakness', async () => {
      const { deps, lines } = setup();
      await runGoalsCommand(['checks', 'g_01'], deps);
      expect(lines.join('\n')).not.toContain('--ack-weak');
    });

    it('an http-only spec does not warn about docker', async () => {
      const http: ExecutableCheck = {
        id: 'h',
        kind: 'http',
        description: 'd',
        method: 'GET',
        url: 'https://x.test/h',
        expectStatus: 200,
        body_match: { op: 'contains', value: 'ok' },
      };
      const { deps, lines } = setup({ draft: draftOf(spec(http)), docker: false });
      await runGoalsCommand(['checks', 'g_01'], deps);
      expect(lines.join('\n')).not.toContain('Docker');
    });

    it('a check that already passes is named', async () => {
      const { deps, lines } = setup({ alreadyPassing: ['rollback-file'] });
      await runGoalsCommand(['checks', 'g_01'], deps);
      expect(lines.join('\n')).toMatch(/rollback-file.*already passes/);
    });

    it('--json carries warning codes, not prose', async () => {
      const { deps, lines } = setup({ docker: false, alreadyPassing: ['rollback-file'] });
      await runGoalsCommand(['checks', 'g_01', '--json'], deps);
      const out = JSON.parse(lines[0] ?? '{}') as { warnings: string[] };
      expect(out.warnings).toEqual(['docker_unavailable', 'already_passing:rollback-file']);
    });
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
    const sha = (s.draft?.draftSha256 ?? '').slice(0, 8);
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

  it('P28: says whether a host will pick the goal up (the CLI starts nothing itself)', async () => {
    const running = approve(['--ack-weak'], { hostRunning: () => true });
    expect(await running.run()).toBe(0);
    expect(running.lines.join('\n')).toContain('will run on the running Ethos host');

    const absent = approve(['--ack-weak'], { hostRunning: () => false });
    expect(await absent.run()).toBe(0);
    expect(absent.lines.join('\n')).toContain('No Ethos host is running');
    expect(absent.lines.join('\n')).toContain('ethos serve');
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
    expect(
      await runGoalsCommand(['approve', 'g_01', '--rev', '2', '--sha', 'deadbeef'], s.deps),
    ).toBe(2);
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

  // P16: approval binds to rev AND at least 8 hex of the full hash (goal-checks.ts approveShownDraft).
  describe('binds to the shown rev and hash', () => {
    const full = () => setup().draft?.draftSha256 ?? '';

    it('--rev is required', async () => {
      const s = setup();
      await expect(
        runGoalsCommand(['approve', 'g_01', '--sha', full().slice(0, 8)], s.deps),
      ).rejects.toMatchObject({ code: 'INVALID_INPUT' });
      expect(s.approveDraft).not.toHaveBeenCalled();
    });

    it('a prefix shorter than 8 is refused even when it matches', async () => {
      const s = setup();
      await expect(
        runGoalsCommand(['approve', 'g_01', '--rev', '2', '--sha', full().slice(0, 7)], s.deps),
      ).rejects.toMatchObject({ code: 'INVALID_INPUT' });
      expect(s.approveDraft).not.toHaveBeenCalled();
    });

    it('4 matching characters followed by different ones is a conflict', async () => {
      const s = setup();
      const forged = `${full().slice(0, 4)}${full().slice(4, 8) === 'ffff' ? '0000' : 'ffff'}`;
      expect(
        await runGoalsCommand(['approve', 'g_01', '--rev', '2', '--sha', forged], s.deps),
      ).toBe(2);
      expect(s.approveDraft).not.toHaveBeenCalled();
    });

    it('a 12-character prefix that matches 8 and differs after is a conflict', async () => {
      const s = setup();
      const f = full();
      const forged = `${f.slice(0, 8)}${f.slice(8, 12) === 'ffff' ? '0000' : 'ffff'}`;
      expect(
        await runGoalsCommand(['approve', 'g_01', '--rev', '2', '--sha', forged], s.deps),
      ).toBe(2);
      expect(s.approveDraft).not.toHaveBeenCalled();
    });

    it('--rev 0 is a usage error, not a conflict', async () => {
      const s = setup();
      await expect(
        runGoalsCommand(['approve', 'g_01', '--rev', '0', '--sha', full().slice(0, 8)], s.deps),
      ).rejects.toMatchObject({ code: 'INVALID_INPUT' });
      expect(s.approveDraft).not.toHaveBeenCalled();
    });

    it('a substring from the middle of the hash is not a prefix', async () => {
      const s = setup();
      expect(
        await runGoalsCommand(
          ['approve', 'g_01', '--rev', '2', '--sha', full().slice(2, 10)],
          s.deps,
        ),
      ).toBe(2);
      expect(s.approveDraft).not.toHaveBeenCalled();
    });

    it('an uppercase prefix is accepted', async () => {
      const s = setup();
      expect(
        await runGoalsCommand(
          ['approve', 'g_01', '--rev', '2', '--sha', full().slice(0, 12).toUpperCase()],
          s.deps,
        ),
      ).toBe(0);
      expect(s.approveDraft).toHaveBeenCalledWith(
        expect.objectContaining({ rev: 2, draftSha256: full() }),
      );
    });

    it('the printed hint carries --rev and an 8-character sha', async () => {
      const s = setup();
      await runGoalsCommand(['checks', 'g_01'], s.deps);
      expect(s.lines.join('\n')).toContain(
        `ethos goals approve g_01 --rev 2 --sha ${full().slice(0, 8)}`,
      );
    });
  });
});

describe('exit codes fail closed', () => {
  afterEach(() => {
    process.exitCode = undefined;
  });

  it('an unknown review code is an error, never exit 0', () => {
    expect(() => goalChecksExitCode('brand_new_code' as never)).toThrow(EthosError);
  });

  it('runGoals sets the process exit code of a refusal', async () => {
    const s = setup({
      approve: async () => {
        throw new ReviewServiceError('forbidden', 'T2 needs an operator');
      },
    });
    await runGoals(
      ['approve', 'g_01', '--rev', '2', '--sha', (s.draft?.draftSha256 ?? '').slice(0, 8)],
      async () => s.deps,
    );
    expect(process.exitCode).toBe(3);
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
