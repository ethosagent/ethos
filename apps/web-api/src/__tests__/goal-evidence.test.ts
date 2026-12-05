import type { EvidenceRow, Goal } from '@ethosagent/types';
import { ReviewServiceError } from '@ethosagent/wiring';
import { describe, expect, it, vi } from 'vitest';
import {
  EVIDENCE_WIRE_TEXT_CAP,
  type EvidenceReader,
  type GoalReviewPort,
  GoalReviewWebService,
  REOPEN_REASON_CAP,
} from '../services/goal-review.service';

// The evidence page's two reads (`goals.evidence.list|get`) and `goals.reopen`.

const goal = (status: string) => ({ id: 'g1', status, personalityId: 'p' }) as unknown as Goal;
const row = (id: string, over: Partial<EvidenceRow> = {}): EvidenceRow => ({
  id,
  goalId: 'g1',
  attemptN: 1,
  criterionId: 'c1',
  kind: 'check_stdout',
  producer: 'runner',
  contentSha256: 'a'.repeat(64),
  bytes: 5,
  mime: 'text/plain',
  redacted: false,
  truncated: false,
  createdAt: 1,
  purgedAt: null,
  ...over,
});

function setup(
  status = 'completed',
  rows: EvidenceRow[] = [row('e1')],
  read: EvidenceReader['read'] = async () => ({ text: 'hello' }),
) {
  const listEvidence = vi.fn((_id: string, _o?: { attemptN?: number }) => rows);
  const review: GoalReviewPort = {
    approveDraft: vi.fn(),
    rejectDraft: vi.fn(),
    decideReview: vi.fn(),
    markReviewStarted: vi.fn(),
    reopen: vi.fn(() => goal('completed')),
  };
  const readSpy = vi.fn(read);
  const svc = new GoalReviewWebService({
    store: {
      get: (id) => (id === 'g1' ? goal(status) : null),
      getAttempts: () => [],
      getEvents: () => [],
      listEvidence,
      latestDraft: () => null,
      getLock: () => null,
      saveDraft: vi.fn() as never,
    },
    review,
    evidence: { read: readSpy },
    dockerAvailable: async () => true,
    configuredDrivers: () => new Set(),
  });
  return { svc, review, listEvidence, readSpy };
}

describe('goals.evidence.list', () => {
  it('lists the goal rows, scoped to an attempt when asked', async () => {
    const { svc, listEvidence } = setup();
    expect(await svc.evidenceList({ id: 'g1', attemptN: 2 })).toEqual({ rows: [row('e1')] });
    expect(listEvidence).toHaveBeenCalledWith('g1', { attemptN: 2 });
  });

  it('records review_started when the goal is in review (Carry from E2)', async () => {
    const { svc, review } = setup('needs_review');
    await svc.evidenceList({ id: 'g1' });
    expect(review.markReviewStarted).toHaveBeenCalledWith('g1', 'web');
  });

  it('an unknown goal is a 404', async () => {
    const { svc } = setup();
    await expect(svc.evidenceList({ id: 'nope' })).rejects.toMatchObject({ status: 404 });
  });
});

describe('goals.evidence.get', () => {
  it('reads as the operator and returns the text with its flags', async () => {
    const r = row('e1', { redacted: true, truncated: true });
    const { svc, readSpy } = setup('completed', [r]);
    expect(await svc.evidenceGet({ id: 'g1', evidenceId: 'e1' })).toEqual({
      mime: 'text/plain',
      text: 'hello',
      redacted: true,
      truncated: true,
    });
    expect(readSpy).toHaveBeenCalledWith(r, { operator: true });
  });

  it('a row of another goal is a 404 and nothing is read', async () => {
    const { svc, readSpy } = setup('completed', [row('e1')]);
    await expect(svc.evidenceGet({ id: 'g1', evidenceId: 'other' })).rejects.toMatchObject({
      status: 404,
    });
    expect(readSpy).not.toHaveBeenCalled();
  });

  it('a purged blob is 410', async () => {
    const { svc } = setup('completed', [row('e1')], async () => ({ refused: 'purged' }));
    await expect(svc.evidenceGet({ id: 'g1', evidenceId: 'e1' })).rejects.toMatchObject({
      status: 410,
      orpcCode: 'GONE',
    });
  });

  it('missing bytes are 404; tampered bytes are a 500, never served', async () => {
    const miss = setup('completed', [row('e1')], async () => ({ refused: 'missing' }));
    await expect(miss.svc.evidenceGet({ id: 'g1', evidenceId: 'e1' })).rejects.toMatchObject({
      status: 404,
    });
    const bad = setup('completed', [row('e1')], async () => ({ refused: 'hash_mismatch' }));
    await expect(bad.svc.evidenceGet({ id: 'g1', evidenceId: 'e1' })).rejects.toMatchObject({
      status: 500,
    });
  });

  it('caps the text on the wire and says it was truncated', async () => {
    const big = 'x'.repeat(EVIDENCE_WIRE_TEXT_CAP + 10);
    const { svc } = setup('completed', [row('e1')], async () => ({ text: big }));
    const out = await svc.evidenceGet({ id: 'g1', evidenceId: 'e1' });
    expect(out.text.length).toBe(EVIDENCE_WIRE_TEXT_CAP);
    expect(out.truncated).toBe(true);
  });

  it('a server without an evidence store answers 503', async () => {
    const svc = new GoalReviewWebService({
      store: {
        get: () => goal('completed'),
        getAttempts: () => [],
        getEvents: () => [],
        listEvidence: () => [row('e1')],
        latestDraft: () => null,
        getLock: () => null,
        saveDraft: vi.fn() as never,
      },
      review: {
        approveDraft: vi.fn(),
        rejectDraft: vi.fn(),
        decideReview: vi.fn(),
        markReviewStarted: vi.fn(),
        reopen: vi.fn(),
      },
      dockerAvailable: async () => true,
      configuredDrivers: () => new Set(),
    });
    await expect(svc.evidenceGet({ id: 'g1', evidenceId: 'e1' })).rejects.toMatchObject({
      status: 503,
    });
  });
});

describe('goals.reopen', () => {
  it('forwards the reason as the web actor', async () => {
    const { svc, review } = setup();
    const out = await svc.reopen({ id: 'g1', reason: 'not done' });
    expect(out.goal.status).toBe('completed');
    expect(review.reopen).toHaveBeenCalledWith({
      goalId: 'g1',
      reason: 'not done',
      actor: 'web',
      via: 'web',
    });
  });

  it('a refusal is a 409', async () => {
    const { svc, review } = setup();
    review.reopen = () => {
      throw new ReviewServiceError('bad_state', 'goal g1 was already reopened');
    };
    await expect(svc.reopen({ id: 'g1', reason: 'x' })).rejects.toMatchObject({ status: 409 });
  });

  it('trims the reason and caps it at REOPEN_REASON_CAP', async () => {
    const { svc, review } = setup();
    await svc.reopen({ id: 'g1', reason: `  ${'y'.repeat(REOPEN_REASON_CAP + 50)}  ` });
    expect(review.reopen).toHaveBeenCalledWith(
      expect.objectContaining({ reason: 'y'.repeat(REOPEN_REASON_CAP) }),
    );
  });

  it('an empty or whitespace-only reason is a 422 and records nothing', async () => {
    const { svc, review } = setup();
    for (const reason of ['', '   \n\t']) {
      await expect(svc.reopen({ id: 'g1', reason })).rejects.toMatchObject({
        status: 422,
        orpcCode: 'UNPROCESSABLE_CONTENT',
      });
    }
    expect(review.reopen).not.toHaveBeenCalled();
  });
});

describe('goals.reopen on the routed service', () => {
  it('goes to the loop that owns the goal, and answers like the direct path', async () => {
    const { svc, review } = setup();
    const team: GoalReviewPort<'web' | 'cli'> = {
      approveDraft: vi.fn(),
      rejectDraft: vi.fn(),
      decideReview: vi.fn(),
      markReviewStarted: vi.fn(),
      reopen: vi.fn(() => goal('completed')),
    };
    const routed = svc.routedBy(async (pid) => (pid === 'p' ? { review: team } : undefined));
    await routed.reopen({ id: 'g1', reason: 'not done' });
    expect(team.reopen).toHaveBeenCalledWith(expect.objectContaining({ goalId: 'g1' }));
    expect(review.reopen).not.toHaveBeenCalled();
    // The same refusal as the direct path: a ReviewServiceError becomes its wire status.
    team.reopen = () => {
      throw new ReviewServiceError('bad_state', 'goal g1 was already reopened');
    };
    await expect(routed.reopen({ id: 'g1', reason: 'x' })).rejects.toMatchObject({ status: 409 });
  });
});

describe('goals.checks.get facts', () => {
  const spec = (run: string) => ({
    version: 1 as const,
    checks: [
      {
        id: 'c1',
        kind: 'command' as const,
        description: 'd',
        run,
        stdout: { op: 'contains' as const, value: 'ok' },
      },
    ],
    rubric: [],
    threshold: 0.8,
  });
  const make = (lockSpec: ReturnType<typeof spec> | null, draftSpec: ReturnType<typeof spec>) =>
    new GoalReviewWebService({
      store: {
        get: () => goal('completed'),
        getAttempts: () => [],
        getEvents: () => [],
        listEvidence: () => [],
        latestDraft: () => ({ spec: draftSpec, draftedBy: 'agent' }) as never,
        getLock: () => (lockSpec ? ({ tier: 'T1', payload: { spec: lockSpec } } as never) : null),
        saveDraft: vi.fn() as never,
      },
      review: {
        approveDraft: vi.fn(),
        rejectDraft: vi.fn(),
        decideReview: vi.fn(),
        markReviewStarted: vi.fn(),
        reopen: vi.fn(),
      },
      dockerAvailable: async () => true,
      configuredDrivers: () => new Set(),
    });

  it('describes the locked spec once locked, not a later draft', async () => {
    const view = await make(spec('pnpm locked'), spec('pnpm drafted-later')).get('g1');
    expect(view.facts.c1?.join(' ')).toContain('pnpm locked');
    expect(view.facts.c1?.join(' ')).not.toContain('drafted-later');
  });

  it('describes the draft before a lock exists', async () => {
    const view = await make(null, spec('pnpm drafted')).get('g1');
    expect(view.facts.c1?.join(' ')).toContain('pnpm drafted');
  });
});
