// G-MSN-VERIFY: the commit a mission goal's checks ran against is recorded in `verify_done` for EVERY
// decision (`verifyDonePayload`), and a PERSON's accept of that attempt stamps it as the goal's verifiedSha
// (`finishReview`), keeping the `human` level. An accept by the mission itself, or with no recorded sha, stamps
// nothing. The verifier is a fake port.
import { DefaultHookRegistry } from '@ethosagent/core';
import { ReviewGoalStore } from '@ethosagent/goal-store/review';
import type { AgentEvent, Goal, LockPayload } from '@ethosagent/types';
import { beforeEach, describe, expect, it } from 'vitest';
import { GoalRunner } from '../index';
import type { GoalVerifierPort, GoalVerifyResult } from '../verifier-port';

const SHA = 'a'.repeat(40);

async function waitFor(cond: () => boolean, what: string): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < 3000) {
    if (cond()) return;
    await new Promise((r) => setTimeout(r, 5));
  }
  throw new Error(`timed out waiting for ${what}`);
}

const PAYLOAD = {
  v: 1,
  goalId: 'x',
  goalTextSha256: 'h',
  spec: { version: 1, checks: [], rubric: [], threshold: 0.8 },
  lockedFiles: [],
  baseline: { gitHead: null, manifestSha256: 'm' },
  sandbox: { image: 'img', imagesByDriver: {} },
  judge: { panel: [] },
  tier: 'T0',
} as LockPayload;

const base = { score: 0, perCriterion: [], lockSha256: 's', flags: [] };
const review = (checkedSha?: string): GoalVerifyResult => ({
  ...base,
  decision: 'review',
  reviewReason: 'judges disagree',
  ...(checkedSha ? { checkedSha } : {}),
});
const retry = (checkedSha?: string): GoalVerifyResult => ({
  ...base,
  decision: 'retry',
  ...(checkedSha ? { checkedSha } : {}),
});
const converged: GoalVerifyResult = {
  ...base,
  score: 1,
  decision: 'converged',
  level: 'verified',
  verifiedSha: SHA,
  checkedSha: SHA,
};

describe('the checked commit is recorded, and a person accept stamps it', () => {
  let store: ReviewGoalStore;
  let verdicts: GoalVerifyResult[];

  const port: GoalVerifierPort = {
    needsApproval: () => ({ outcome: 'skip' }),
    autoLock: async () => false,
    approvedCheckDescriptions: () => [],
    latestDraftRev: () => 0,
    captureBaseline: async () => {},
    verify: async () => verdicts.shift() ?? converged,
  };
  const runner = () =>
    new GoalRunner({
      store,
      hooks: new DefaultHookRegistry(),
      verifier: port,
      verifierMode: 'optional',
      runAttempt: async function* (): AsyncGenerator<AgentEvent> {
        yield { type: 'done', text: 'out', turnCount: 1 };
      },
    });
  const make = (origin: string, maxAttempts = 3): Goal => {
    const goal = store.create({
      userId: 'u',
      personalityId: 'p',
      origin,
      title: 'Ship it',
      goalText: 'Do the thing',
      maxAttempts,
    });
    store.lockChecks({
      goalId: goal.id,
      payload: { ...PAYLOAD, goalId: goal.id },
      payloadSha256: 's',
      approvedBy: 'me',
      approvedVia: 'cli',
      tier: 'T0',
    });
    return goal;
  };
  const inReview = async (
    r: GoalRunner,
    first: GoalVerifyResult,
    origin = 'mission:m1',
  ): Promise<Goal> => {
    const goal = make(origin);
    verdicts.push(first);
    await r.startGoal(goal.id);
    await waitFor(() => store.get(goal.id)?.status === 'needs_review', 'needs_review');
    return goal;
  };

  beforeEach(() => {
    store = new ReviewGoalStore(':memory:');
    verdicts = [];
  });

  const verifyDone = (id: string) =>
    store.getEvents(id).filter((e) => e.eventType === 'verify_done');

  it('verify_done carries the checked sha for a review, a retry and a converged decision', async () => {
    const r = runner();
    verdicts.push(retry(SHA), review(SHA));
    const goal = make('mission:m1');
    await r.startGoal(goal.id);
    await waitFor(() => store.get(goal.id)?.status === 'needs_review', 'needs_review');
    expect(verifyDone(goal.id).map((e) => [e.payload.decision, e.payload.sha])).toEqual([
      ['retry', SHA],
      ['review', SHA],
    ]);
    const done = make('mission:m1');
    await r.startGoal(done.id);
    await waitFor(() => store.get(done.id)?.status === 'completed', 'completed');
    expect(verifyDone(done.id)[0]?.payload).toMatchObject({ decision: 'converged', sha: SHA });
  });

  it('a result with no checked sha records none', async () => {
    const goal = await inReview(runner(), review());
    expect(verifyDone(goal.id)[0]?.payload).not.toHaveProperty('sha');
  });

  it.each(['alice', 'cli:bob'])('a person (%s) accepting stamps the sha', async (actor) => {
    const r = runner();
    const goal = await inReview(r, review(SHA));
    expect(r.finishReview(goal.id, { kind: 'accept', note: '', actor })).toBe('completed');
    expect(store.get(goal.id)).toMatchObject({ verificationLevel: 'human', verifiedSha: SHA });
  });

  it('the mission:auto YOLO accept (via mission_yolo) stamps the sha; nothing else of the mission does', async () => {
    const r = runner();
    const goal = await inReview(r, review(SHA));
    expect(
      r.finishReview(goal.id, {
        kind: 'accept',
        note: '',
        actor: 'mission:auto',
        via: 'mission_yolo',
      }),
    ).toBe('completed');
    expect(store.get(goal.id)).toMatchObject({ verificationLevel: 'human', verifiedSha: SHA });
    for (const who of [
      { actor: 'mission:other', via: 'mission_yolo' as const },
      { actor: 'mission:auto', via: 'cli' as const },
    ]) {
      const g = await inReview(r, review(SHA));
      r.finishReview(g.id, { kind: 'accept', note: '', ...who });
      expect(store.get(g.id)?.verifiedSha ?? null).toBeNull();
    }
  });

  it('verify_done records whether the checked attempt ran sandboxed', async () => {
    const r = runner();
    verdicts.push({ ...review(SHA), checkedSandboxed: true });
    const goal = make('mission:m1');
    await r.startGoal(goal.id);
    await waitFor(() => store.get(goal.id)?.status === 'needs_review', 'needs_review');
    expect(verifyDone(goal.id)[0]?.payload).toMatchObject({ sha: SHA, sandboxed: true });
    expect(store.getAttempts(goal.id).at(-1)?.verdict).not.toHaveProperty('checkedSandboxed');
    const plain = await inReview(r, review(SHA));
    expect(verifyDone(plain.id)[0]?.payload).not.toHaveProperty('sandboxed');
  });

  it.each([
    ['the mission itself', { actor: 'mission:auto' }, review(SHA), 'mission:m1'],
    ['no actor', {}, review(SHA), 'mission:m1'],
    ['no recorded sha', { actor: 'alice' }, review(), 'mission:m1'],
    ['a goal that is not a mission goal', { actor: 'alice' }, review(SHA), 'cli'],
  ])('%s: stamps nothing', async (_n, who, first, origin) => {
    const r = runner();
    const goal = await inReview(r, first, origin);
    expect(r.finishReview(goal.id, { kind: 'accept', note: '', ...who })).toBe('completed');
    expect(store.get(goal.id)).toMatchObject({ verificationLevel: 'human' });
    expect(store.get(goal.id)?.verifiedSha ?? null).toBeNull();
  });

  it('a sha recorded for another attempt is not stamped', async () => {
    const r = runner();
    const goal = await inReview(r, review());
    store.appendEvent(goal.id, 'verify_done', { attemptN: 7, decision: 'review', sha: SHA });
    expect(r.finishReview(goal.id, { kind: 'accept', note: '', actor: 'alice' })).toBe('completed');
    expect(store.get(goal.id)?.verifiedSha ?? null).toBeNull();
  });

  it('a malformed sha is not stamped', async () => {
    const r = runner();
    const goal = await inReview(r, review('not-a-sha'));
    expect(r.finishReview(goal.id, { kind: 'accept', note: '', actor: 'alice' })).toBe('completed');
    expect(store.get(goal.id)?.verifiedSha ?? null).toBeNull();
  });
});
