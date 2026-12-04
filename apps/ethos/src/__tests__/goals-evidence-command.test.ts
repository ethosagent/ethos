import { EthosError, type EvidenceRow, type Goal, type GoalAttempt } from '@ethosagent/types';
import { describe, expect, it, vi } from 'vitest';
import { type GoalsCommandDeps, runGoalsCommand } from '../commands/goals';
import { EVIDENCE_PRINT_CAP } from '../lib/goal-evidence-cli';

// ethos goals evidence <id> [<evidence id | sha256 prefix>]: what was checked, and the bytes behind it.

const goal = {
  id: 'g_01',
  title: 'ship it',
  status: 'completed',
  verificationLevel: 'verified',
  maxAttempts: 3,
} as Goal;

const SHA_A = 'a'.repeat(64);
const SHA_B = `${'b'.repeat(8)}${'c'.repeat(56)}`;

function row(over: Partial<EvidenceRow>): EvidenceRow {
  return {
    id: 'ev_1',
    goalId: 'g_01',
    attemptN: 1,
    criterionId: 'build',
    kind: 'check_stdout',
    producer: 'runner',
    contentSha256: SHA_A,
    bytes: 12,
    mime: 'text/plain',
    redacted: false,
    truncated: false,
    createdAt: 1,
    purgedAt: null,
    ...over,
  };
}

const ROWS: EvidenceRow[] = [
  row({}),
  row({
    id: 'ev_2',
    criterionId: 'readable',
    kind: 'judge_rationale',
    producer: 'judge',
    contentSha256: SHA_B,
  }),
  row({
    id: 'ev_3',
    criterionId: null,
    kind: 'worker_summary',
    producer: 'worker',
    contentSha256: 'd'.repeat(64),
  }),
  row({ id: 'ev_other', goalId: 'g_99', contentSha256: 'e'.repeat(64) }),
];

const attempt = {
  n: 1,
  verdict: {
    score: 0.9,
    perCriterion: [
      {
        id: 'build',
        pass: true,
        evidence: 'exit 0',
        status: 'pass',
        strength: 'strong',
        method: 'sandbox',
        evidenceIds: ['ev_1'],
      },
      {
        id: 'readable',
        pass: true,
        evidence: 'ok',
        status: 'pass',
        strength: 'weak',
        method: 'panel',
        evidenceIds: ['ev_2'],
      },
    ],
  },
} as unknown as GoalAttempt;

function setup(read?: (r: EvidenceRow) => Promise<{ text: string } | { refused: never }>) {
  const lines: string[] = [];
  const reader = read ? { read: vi.fn(read as never) } : undefined;
  const deps = {
    store: {
      get: (id: string) => (id === 'g_01' ? goal : null),
      getAttempts: () => [attempt],
      getEvents: () => [],
      listEvidence: () => ROWS.filter((r) => r.goalId === 'g_01'),
      latestDraft: () => null,
      getLock: () => null,
    } as never,
    review: {} as never,
    ...(reader ? { evidence: reader as never } : {}),
    dockerAvailable: async () => true,
    out: (l: string) => lines.push(l),
    err: () => {},
  } satisfies GoalsCommandDeps;
  return { deps, lines, reader };
}

describe('ethos goals evidence <id>', () => {
  it('lists each criterion with status, strength, method and the evidence hashes', async () => {
    const { deps, lines } = setup();
    expect(await runGoalsCommand(['evidence', 'g_01'], deps)).toBe(0);
    const text = lines.join('\n');
    expect(text).toContain('verification: verified');
    expect(text).toMatch(/build\s+pass\s+strong\s+sandbox/);
    expect(text).toMatch(/readable\s+pass\s+weak\s+panel/);
    expect(text).toContain(`sha256:${SHA_A.slice(0, 12)}`);
    expect(text).toContain(`sha256:${SHA_B.slice(0, 12)}`);
    expect(text).toContain('Claimed by the agent');
    expect(text).toContain('ev_3');
  });

  it('prints --json', async () => {
    const { deps, lines } = setup();
    expect(await runGoalsCommand(['evidence', 'g_01', '--json'], deps)).toBe(0);
    const out = JSON.parse(lines.join('\n'));
    expect(out.criteria.map((c: { id: string }) => c.id)).toEqual(['build', 'readable']);
    expect(out.claimed.map((r: EvidenceRow) => r.id)).toEqual(['ev_3']);
  });

  it('an unknown goal is NOT_FOUND', async () => {
    const { deps } = setup();
    await expect(runGoalsCommand(['evidence', 'nope'], deps)).rejects.toMatchObject({
      code: 'NOT_FOUND',
    });
  });
});

describe('ethos goals evidence <id> <key>', () => {
  it('prints the blob of a row by id, and by a sha256 prefix', async () => {
    const { deps, lines, reader } = setup(async () => ({ text: 'build ok' }));
    expect(await runGoalsCommand(['evidence', 'g_01', 'ev_1'], deps)).toBe(0);
    expect(await runGoalsCommand(['evidence', 'g_01', SHA_B.slice(0, 10)], deps)).toBe(0);
    expect(lines).toEqual(['build ok', 'build ok']);
    expect(reader?.read).toHaveBeenLastCalledWith(expect.objectContaining({ id: 'ev_2' }), {
      operator: true,
    });
  });

  it("another goal's evidence is not found, and a short prefix is not a hash", async () => {
    const { deps, reader } = setup(async () => ({ text: 'x' }));
    await expect(runGoalsCommand(['evidence', 'g_01', 'ev_other'], deps)).rejects.toMatchObject({
      code: 'NOT_FOUND',
    });
    await expect(runGoalsCommand(['evidence', 'g_01', 'aaaa'], deps)).rejects.toMatchObject({
      code: 'NOT_FOUND',
    });
    expect(reader?.read).not.toHaveBeenCalled();
  });

  it('purged, missing and tampered bytes are errors with the web meaning', async () => {
    for (const [refused, code, text] of [
      ['purged', 'NOT_FOUND', 'purged'],
      ['missing', 'NOT_FOUND', 'missing'],
      ['hash_mismatch', 'INTERNAL', 'hash_mismatch'],
    ] as const) {
      const { deps } = setup(async () => ({ refused }) as never);
      const err = await runGoalsCommand(['evidence', 'g_01', 'ev_1'], deps).catch((e) => e);
      expect(err).toBeInstanceOf(EthosError);
      expect(err).toMatchObject({ code });
      expect(String(err.message)).toContain(text);
    }
  });

  it('caps the text and says so', async () => {
    const { deps, lines } = setup(async () => ({ text: 'x'.repeat(EVIDENCE_PRINT_CAP + 10) }));
    expect(await runGoalsCommand(['evidence', 'g_01', 'ev_1'], deps)).toBe(0);
    expect(lines[0]).toHaveLength(EVIDENCE_PRINT_CAP);
    expect(lines.at(-1)).toBe('[truncated]');
  });

  it('strips terminal control characters from what a worker wrote', async () => {
    const { deps, lines } = setup(async () => ({
      text: 'ok\u001b[2J\u001b]0;pwned\u0007 done\u0008\r\nline2\u009b',
    }));
    await runGoalsCommand(['evidence', 'g_01', 'ev_1'], deps);
    expect(lines[0]).toBe('ok[2J]0;pwned done\nline2');
  });

  it('without an evidence store it is NOT_CONFIGURED', async () => {
    const { deps } = setup();
    await expect(runGoalsCommand(['evidence', 'g_01', 'ev_1'], deps)).rejects.toMatchObject({
      code: 'NOT_CONFIGURED',
    });
  });

  it('evidence prune is not implemented here (F3): it is not a key either', async () => {
    const { deps } = setup(async () => ({ text: 'x' }));
    await expect(runGoalsCommand(['evidence', 'g_01', 'prune'], deps)).rejects.toMatchObject({
      code: 'NOT_FOUND',
    });
  });
});
