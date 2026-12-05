import type { Goal, GoalCheckDraft } from '@ethosagent/types';
import { describe, expect, it, vi } from 'vitest';
import { runGoalsCommand } from '../commands/goals';
import { warningProse } from '../lib/goal-checks';

// `ethos goals checks draft <id>` (task GAPS-2, D13): foreground drafting of an older goal.
const SHA = 'ab'.repeat(32);
const draft = {
  goalId: 'g_01',
  rev: 2,
  spec: { version: 1, checks: [], rubric: [], threshold: 0.8 },
  draftSha256: SHA,
  draftedBy: 'agent',
  notes: null,
  createdAt: 1,
} as unknown as GoalCheckDraft;

type DraftResult =
  | { ok: true; outcome?: 'parked' | 'no_checks_proposed' | 'ended' }
  | { ok: false; reason: string };

function setup(
  o: {
    result?: DraftResult;
    status?: string;
    attempts?: number;
    /** The draft already present before this run (its rev is 2, so a run that drafts nothing leaves it unchanged). */
    preexisting?: boolean;
  } = {},
) {
  const lines: string[] = [];
  const order: string[] = [];
  let status = 'interrupted';
  let rev = o.preexisting ? 2 : 0;
  const draftChecks = vi.fn(async (_id: string) => {
    order.push('draftChecks');
    const r: DraftResult = o.result ?? { ok: true };
    if (!r.ok) return r;
    const outcome = r.outcome ?? 'parked';
    // The planning turn is still running when `draftChecks` answers: the goal only changes once `outcome` settles.
    return {
      ok: true as const,
      outcome: (async () => {
        await new Promise((resolve) => setTimeout(resolve, 5));
        if (outcome === 'parked') {
          status = o.status ?? 'awaiting_approval';
          rev = 2;
        } else if (outcome === 'ended') status = o.status ?? 'failed';
        return outcome;
      })(),
    };
  });
  const whenIdle = vi.fn(async () => {
    order.push('whenIdle');
  });
  const deps = {
    store: {
      get: (id: string) => (id === 'g_01' ? ({ id, title: 'T', status } as unknown as Goal) : null),
      latestDraft: () => (rev === 0 ? null : { ...draft, rev }),
      getLock: () => null,
      getAttempts: () => Array.from({ length: o.attempts ?? 0 }, () => ({}) as never),
      getEvents: () => [],
      listEvidence: () => [],
    },
    review: {
      approveDraft: vi.fn(),
      rejectDraft: vi.fn(),
      decideReview: vi.fn(),
      markReviewStarted: vi.fn(),
      reopen: vi.fn(),
    },
    dockerAvailable: async () => true,
    run: { draftChecks, whenIdle },
    out: (l: string) => {
      order.push('out');
      lines.push(l);
    },
    err: (l: string) => lines.push(l),
  };
  return {
    deps: deps as unknown as Parameters<typeof runGoalsCommand>[1],
    lines,
    order,
    draftChecks,
  };
}

describe('ethos goals checks draft', () => {
  it('checks draft runs drafting in the foreground and prints the review command', async () => {
    const { deps, lines, order } = setup();
    expect(await runGoalsCommand(['checks', 'draft', 'g_01'], deps)).toBe(0);
    expect(order.slice(0, 2)).toEqual(['draftChecks', 'whenIdle']);
    expect(order.indexOf('out')).toBeGreaterThan(order.indexOf('whenIdle'));
    expect(lines.join('\n')).toContain(
      'Checks drafted for g_01 (rev 2, sha abababab). Review: ethos goals checks g_01',
    );
  });

  it('checks draft exit codes', async () => {
    for (const reason of ['wrong_status', 'locked', 'no_attempts_left']) {
      const { deps, lines } = setup({ result: { ok: false, reason } });
      expect(await runGoalsCommand(['checks', 'draft', 'g_01'], deps)).toBe(2);
      expect(lines.join('\n').length).toBeGreaterThan(0);
    }
    const nf = setup({ result: { ok: false, reason: 'not_found' } });
    await expect(runGoalsCommand(['checks', 'draft', 'g_01'], nf.deps)).rejects.toMatchObject({
      code: 'NOT_FOUND',
    });
    for (const reason of ['verifier_off', 'unavailable']) {
      const { deps } = setup({ result: { ok: false, reason } });
      await expect(runGoalsCommand(['checks', 'draft', 'g_01'], deps)).rejects.toMatchObject({
        code: 'NOT_CONFIGURED',
      });
    }
    await expect(runGoalsCommand(['checks', 'draft'], setup().deps)).rejects.toMatchObject({
      code: 'INVALID_INPUT',
    });
  });

  it('checks draft with no new proposal reports it, exits 1 and says the goal is back where it was (U7)', async () => {
    const { deps, lines } = setup({ result: { ok: true, outcome: 'no_checks_proposed' } });
    expect(await runGoalsCommand(['checks', 'draft', 'g_01'], deps)).toBe(1);
    expect(lines.join('\n')).toContain('No checks were proposed');
    expect(lines.join('\n')).toContain('interrupted');
    expect(lines.join('\n')).not.toContain('Checks drafted for');
  });

  it('checks draft with no new proposal does not show an older draft as just drafted, in text or JSON (U7)', async () => {
    const t = setup({ result: { ok: true, outcome: 'no_checks_proposed' }, preexisting: true });
    expect(await runGoalsCommand(['checks', 'draft', 'g_01'], t.deps)).toBe(1);
    expect(t.lines.join('\n')).not.toContain('Checks drafted for');
    const j = setup({ result: { ok: true, outcome: 'no_checks_proposed' }, preexisting: true });
    expect(await runGoalsCommand(['checks', 'draft', 'g_01', '--json'], j.deps)).toBe(1);
    expect(JSON.parse(j.lines.join(''))).toEqual({
      ok: false,
      reason: 'no_checks_proposed',
      goal: { id: 'g_01', status: 'interrupted' },
      draft: null,
    });
  });

  it('checks draft ending in another status exits 1', async () => {
    const { deps, lines } = setup({ result: { ok: true, outcome: 'ended' }, status: 'failed' });
    expect(await runGoalsCommand(['checks', 'draft', 'g_01'], deps)).toBe(1);
    expect(lines.join('\n')).toContain('Planning ended failed.');
  });

  it('checks draft --json prints the goal and the draft ref', async () => {
    const { deps, lines } = setup();
    expect(await runGoalsCommand(['checks', 'draft', 'g_01', '--json'], deps)).toBe(0);
    expect(JSON.parse(lines.join(''))).toEqual({
      ok: true,
      goal: { id: 'g_01', status: 'awaiting_approval' },
      draft: { rev: 2, draftSha256: SHA },
    });
  });

  it('checks prints the workspace_modified warning when attempts already ran', async () => {
    const { deps, lines } = setup({ preexisting: true, attempts: 2 });
    expect(await runGoalsCommand(['checks', 'g_01'], deps)).toBe(0);
    expect(lines.join('\n')).toContain('already modified by 2 attempt(s)');
    const none = setup({ preexisting: true, attempts: 0 });
    await runGoalsCommand(['checks', 'g_01'], none.deps);
    expect(none.lines.join('\n')).not.toContain('already modified');
  });

  it('checks warnings render workspace_modified as a sentence', () => {
    expect(warningProse('workspace_modified:2')).toMatch(
      /already modified by 2 attempt\(s\) before these checks were drafted/,
    );
  });
});
