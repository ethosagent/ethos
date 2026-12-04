import { SQLiteGoalStore } from '@ethosagent/goal-store';
import type { ExecutableCheck, Goal, GoalCheckDraft, VerifierSpec } from '@ethosagent/types';
import { beforeEach, describe, expect, it, type Mock, vi } from 'vitest';
import { canonicalJson, sha256Hex } from '../canonical';
import { EvidenceStore } from '../evidence-store';
import { buildLockPayload } from '../lock';
import {
  ConflictError,
  ForbiddenError,
  GoalReviewService,
  goalChecksCardId,
  WeakSpecError,
} from '../review-service';

const STRONG: ExecutableCheck = {
  id: 'c1',
  kind: 'command',
  description: 'build prints ok',
  run: 'pnpm build',
  stdout: { op: 'contains', value: 'ok' },
};
const WEAK: ExecutableCheck = {
  id: 'w1',
  kind: 'command',
  description: 'build exits 0',
  run: 'pnpm build',
};
const T2_CHECK: ExecutableCheck = {
  id: 's1',
  kind: 'sql',
  description: 'row exists',
  driver: 'sqlite',
  // biome-ignore lint/suspicious/noTemplateCurlyInString: a secret reference, not a template
  dsn: '${secrets:DB}',
  query: 'select 1',
  expect: { op: 'equals', value: '1' },
};

const spec = (...checks: ExecutableCheck[]): VerifierSpec => ({
  version: 1,
  checks,
  rubric: [],
  threshold: 0.8,
});

const hashOf = (s: VerifierSpec) => sha256Hex(canonicalJson(s));

class MemCas {
  readonly blobs = new Map<string, string>();
  async put(content: string) {
    const h = this.hash(content);
    this.blobs.set(h, content);
    return h;
  }
  async get(h: string) {
    return this.blobs.get(h) ?? null;
  }
  async has(h: string) {
    return this.blobs.has(h);
  }
  hash(content: string) {
    return sha256Hex(content);
  }
  async remove(h: string) {
    this.blobs.delete(h);
  }
}

describe('GoalReviewService', () => {
  let store: SQLiteGoalStore;
  let cas: MemCas;
  let resume: Mock<(id: string) => Promise<boolean>>;
  let approvers: Record<string, string[]>;

  beforeEach(() => {
    store = new SQLiteGoalStore(':memory:');
    cas = new MemCas();
    resume = vi.fn(async (_id: string) => true);
    approvers = { slack: ['U1'] };
  });

  function service(autoApprove: 'never' | 't0' = 'never', duringBuild?: (goal: Goal) => void) {
    const evidence = new EvidenceStore({
      cas,
      rows: store,
      allGoalIds: () => store.list().map((g) => g.id),
    });
    return new GoalReviewService({
      store,
      runner: { resumeAfterApproval: resume, resume: vi.fn(), steer: vi.fn() },
      evidence,
      buildLock: async (goal: Goal, draft: GoalCheckDraft) => {
        await Promise.resolve();
        duringBuild?.(goal);
        return {
          ...buildLockPayload({
            goalId: goal.id,
            goalTextSha256: sha256Hex(goal.goalText),
            spec: draft.spec,
            lockedFiles: [],
            baseline: { gitHead: null, manifestSha256: 'm' },
            sandbox: { image: 'img', imagesByDriver: {} },
            judge: { panel: [] },
          }),
          files: [{ path: 'tests/a.test.ts', text: 'it("a")' }],
        };
      },
      channelApprovers: (p) => new Set(approvers[p] ?? []),
      autoApprove,
    });
  }

  /** A goal parked in awaiting_approval with `s` drafted by `by`. */
  function parked(s: VerifierSpec, by: GoalCheckDraft['draftedBy'] = 'agent') {
    const goal = store.create({
      userId: 'owner',
      personalityId: 'p',
      origin: 'cli',
      title: 't',
      goalText: 'g',
      ...(by === 'creator' ? { verifierSpec: s } : {}),
    });
    const draft =
      by === 'creator'
        ? store.latestDraft(goal.id)
        : store.saveDraft({
            goalId: goal.id,
            spec: s,
            draftSha256: hashOf(s),
            draftedBy: by,
            notes: null,
          });
    if (!draft) throw new Error('no draft');
    store.updateStatus(goal.id, 'awaiting_approval');
    return { goal, draft };
  }

  const approve = (goalId: string, d: GoalCheckDraft, over = {}) => ({
    goalId,
    rev: d.rev,
    draftSha256: d.draftSha256,
    actor: 'U1',
    via: 'web' as const,
    operator: false,
    acknowledgeWeak: false,
    ...over,
  });

  it('approves the shown draft: lock, review row, locked bytes in the CAS, resume', async () => {
    const { goal, draft } = parked(spec(STRONG));
    const lock = await service().approveDraft(approve(goal.id, draft));

    expect(store.getLock(goal.id)?.payloadSha256).toBe(lock.payloadSha256);
    expect(store.listReviews(goal.id).map((r) => r.kind)).toEqual(['approve_checks']);
    const baseline = store.listEvidence(goal.id).filter((e) => e.kind === 'baseline');
    expect(baseline).toHaveLength(1);
    expect(cas.blobs.get(baseline[0]?.contentSha256 ?? '')).toBe('it("a")');
    expect(resume).toHaveBeenCalledWith(goal.id);
  });

  it('R4 stale approval refused', async () => {
    const { goal, draft } = parked(spec(STRONG));
    const newer = spec(STRONG, WEAK);
    store.saveDraft({
      goalId: goal.id,
      spec: newer,
      draftSha256: hashOf(newer),
      draftedBy: 'agent',
      notes: null,
    });

    await expect(service().approveDraft(approve(goal.id, draft))).rejects.toBeInstanceOf(
      ConflictError,
    );
    // Same rev, different hash is refused too.
    const latest = store.latestDraft(goal.id);
    if (!latest) throw new Error('no draft');
    await expect(
      service().approveDraft(approve(goal.id, latest, { draftSha256: `${'0'.repeat(64)}` })),
    ).rejects.toBeInstanceOf(ConflictError);
    expect(store.getLock(goal.id)).toBeNull();
    expect(resume).not.toHaveBeenCalled();
  });

  it('R5 channel approver binding', async () => {
    const { goal, draft } = parked(spec(STRONG));
    const svc = service();

    await expect(
      svc.approveDraft(approve(goal.id, draft, { via: 'channel', platform: 'slack', actor: 'U9' })),
    ).rejects.toBeInstanceOf(ForbiddenError);
    // A listed approver on another platform is not an approver here.
    await expect(
      svc.approveDraft(
        approve(goal.id, draft, { via: 'channel', platform: 'discord', actor: 'U1' }),
      ),
    ).rejects.toBeInstanceOf(ForbiddenError);
    expect(store.getLock(goal.id)).toBeNull();

    const refused = await svc.decideApproval({
      approvalId: goalChecksCardId(goal.id, draft),
      decision: 'allow',
      decidedBy: 'U9',
      channelId: 'c',
      messageTs: '1',
      platform: 'slack',
    });
    expect(refused).toMatchObject({ ok: false });
    expect(store.getLock(goal.id)).toBeNull();

    const ok = await svc.decideApproval({
      approvalId: goalChecksCardId(goal.id, draft),
      decision: 'allow',
      decidedBy: 'U1',
      channelId: 'c',
      messageTs: '1',
      platform: 'slack',
    });
    expect(ok).toEqual({ ok: true });
    expect(store.getLock(goal.id)?.approvedVia).toBe('channel');
  });

  it('R5 T2 never from channel', async () => {
    const { goal, draft } = parked(spec(STRONG, T2_CHECK));
    const svc = service();

    // Even a configured approver who is also an operator cannot approve T2 from a card.
    await expect(
      svc.approveDraft(
        approve(goal.id, draft, { via: 'channel', platform: 'slack', operator: true }),
      ),
    ).rejects.toBeInstanceOf(ForbiddenError);
    // And from the web it needs an operator.
    await expect(svc.approveDraft(approve(goal.id, draft))).rejects.toBeInstanceOf(ForbiddenError);
    expect(store.getLock(goal.id)).toBeNull();

    const lock = await svc.approveDraft(approve(goal.id, draft, { operator: true }));
    expect(lock.tier).toBe('T2');
  });

  it('weak spec needs acknowledge', async () => {
    const { goal, draft } = parked(spec(WEAK));
    const svc = service();

    await expect(svc.approveDraft(approve(goal.id, draft))).rejects.toBeInstanceOf(WeakSpecError);
    expect(store.getLock(goal.id)).toBeNull();
    await svc.approveDraft(approve(goal.id, draft, { acknowledgeWeak: true }));
    expect(store.getLock(goal.id)).not.toBeNull();
  });

  it('creator-authored T0 spec is approved at create', async () => {
    const { goal } = parked(spec(STRONG), 'creator');
    const lock = await service().autoApprove(goal.id);

    expect(lock?.approvedVia).toBe('creator');
    expect(lock?.approvedBy).toBe('owner');
    expect(store.listReviews(goal.id).map((r) => `${r.kind}:${r.via}`)).toEqual([
      'approve_checks:creator',
    ]);
    expect(resume).toHaveBeenCalledWith(goal.id);
  });

  it('a creator-authored T2 spec still parks for an operator', async () => {
    const { goal } = parked(spec(T2_CHECK), 'creator');
    expect(await service('t0').autoApprove(goal.id)).toBeNull();
    expect(store.getLock(goal.id)).toBeNull();
  });

  it('autoApprove t0 records auto_t0 and an audit note', async () => {
    const { goal } = parked(spec(STRONG));
    expect(await service('never').autoApprove(goal.id)).toBeNull();
    expect(store.getLock(goal.id)).toBeNull();

    const lock = await service('t0').autoApprove(goal.id);
    expect(lock?.approvedVia).toBe('auto_t0');
    const review = store.listReviews(goal.id)[0];
    expect(review).toMatchObject({ kind: 'approve_checks', via: 'auto_t0' });
    expect(review?.note).toContain('autoApprove=t0');
    const event = store.getEvents(goal.id).find((e) => e.eventType === 'review_decided');
    expect(event?.payload).toMatchObject({ via: 'auto_t0', autoApprove: 't0' });
  });

  it('autoApprove t0 leaves a weak or higher-tier agent draft for a person', async () => {
    const weak = parked(spec(WEAK));
    const t2 = parked(spec(STRONG, T2_CHECK));
    const svc = service('t0');
    expect(await svc.autoApprove(weak.goal.id)).toBeNull();
    expect(await svc.autoApprove(t2.goal.id)).toBeNull();
  });

  it('rejectDraft cancels, or resumes unverified when asked', async () => {
    const a = parked(spec(STRONG));
    const cancelled = service().rejectDraft({
      goalId: a.goal.id,
      reason: 'wrong checks',
      runUnverified: false,
      actor: 'U1',
      via: 'web',
    });
    expect(cancelled.status).toBe('cancelled');
    expect(resume).not.toHaveBeenCalled();

    const b = parked(spec(STRONG));
    service().rejectDraft({
      goalId: b.goal.id,
      reason: 'just run it',
      runUnverified: true,
      actor: 'U1',
      via: 'web',
    });
    expect(resume).toHaveBeenCalledWith(b.goal.id);
    expect(store.getLock(b.goal.id)).toBeNull();
    expect(store.listReviews(b.goal.id).map((r) => r.kind)).toEqual(['reject_checks']);
  });

  it('a reject or newer draft that lands while the lock is built wins', async () => {
    const a = parked(spec(STRONG));
    await expect(
      service('never', (g) => store.updateStatus(g.id, 'running')).approveDraft(
        approve(a.goal.id, a.draft),
      ),
    ).rejects.toMatchObject({ code: 'bad_state' });
    expect(store.getLock(a.goal.id)).toBeNull();

    const b = parked(spec(STRONG));
    const newer = spec(STRONG, WEAK);
    await expect(
      service('never', (g) =>
        store.saveDraft({
          goalId: g.id,
          spec: newer,
          draftSha256: hashOf(newer),
          draftedBy: 'agent',
          notes: null,
        }),
      ).approveDraft(approve(b.goal.id, b.draft)),
    ).rejects.toBeInstanceOf(ConflictError);
    expect(store.getLock(b.goal.id)).toBeNull();
  });

  it('refuses to act on a goal that is not awaiting approval', async () => {
    const { goal, draft } = parked(spec(STRONG));
    store.updateStatus(goal.id, 'running');
    await expect(service().approveDraft(approve(goal.id, draft))).rejects.toMatchObject({
      code: 'bad_state',
    });
  });
});
