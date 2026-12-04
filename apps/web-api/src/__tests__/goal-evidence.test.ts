import type { EvidenceRow, Goal } from '@ethosagent/types';
import { ReviewServiceError } from '@ethosagent/wiring';
import { describe, expect, it, vi } from 'vitest';
import {
  EVIDENCE_WIRE_TEXT_CAP,
  type EvidenceReader,
  type GoalReviewPort,
  GoalReviewWebService,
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
});
