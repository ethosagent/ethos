import { SQLiteGoalStore } from '@ethosagent/goal-store';
import type { ExecutableCheck, Goal, GoalCheckDraft, VerifierSpec } from '@ethosagent/types';
import { beforeEach, describe, expect, it, type Mock, vi } from 'vitest';
import { canonicalJson, sha256Hex } from '../canonical';
import { EvidenceStore } from '../evidence-store';
import { buildLockPayload } from '../lock';
import {
  type BuiltLock,
  evaluateApproval,
  GoalReviewService,
  goalChecksCardId,
  ReviewServiceError,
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
const T1_CHECK: ExecutableCheck = {
  id: 'n1',
  kind: 'command',
  description: 'fetches a page',
  run: 'curl -s https://example.com',
  network: 'egress',
  stdout: { op: 'contains', value: 'Example' },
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
const LOCKED_TEXT = 'const KEY = "AKIAIOSFODNN7EXAMPLE";\nit("a");\n';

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

type Resume = Mock<(id: string) => Promise<boolean>>;

describe('evaluateApproval', () => {
  const draft = (s: VerifierSpec, by: GoalCheckDraft['draftedBy'] = 'agent') =>
    ({ spec: s, draftedBy: by }) as GoalCheckDraft;

  it('decides who may approve, from the draft alone', () => {
    expect(evaluateApproval(draft(spec(STRONG)), 'never')).toEqual({
      tier: 'T0',
      strong: true,
      needs: 'person',
    });
    expect(evaluateApproval(draft(spec(STRONG)), 't0').needs).toBe('auto');
    // auto_t0 is T0 and strong only.
    expect(evaluateApproval(draft(spec(T1_CHECK)), 't0')).toMatchObject({
      tier: 'T1',
      needs: 'person',
    });
    expect(evaluateApproval(draft(spec(WEAK)), 't0')).toMatchObject({
      strong: false,
      needs: 'person',
    });
    expect(evaluateApproval(draft(spec(STRONG, T2_CHECK)), 't0').needs).toBe('person');
    // creator drafts: T0 and T1 are approved by the author, T2 is not.
    expect(evaluateApproval(draft(spec(T1_CHECK), 'creator'), 'never').needs).toBe('creator');
    expect(evaluateApproval(draft(spec(T2_CHECK), 'creator'), 't0').needs).toBe('person');
  });
});

describe('GoalReviewService', () => {
  let store: SQLiteGoalStore;
  let cas: MemCas;
  let resume: Resume;
  let reject: Mock<(id: string, o: { runUnverified: boolean }) => Promise<boolean>>;
  let approvers: Record<string, string[]>;
  let built: (goal: Goal, draft: GoalCheckDraft) => BuiltLock;
  let duringBuild: ((goal: Goal) => void) | undefined;

  const goodBuild = (goal: Goal, draft: GoalCheckDraft): BuiltLock => ({
    ...buildLockPayload({
      goalId: goal.id,
      goalTextSha256: sha256Hex(goal.goalText),
      spec: draft.spec,
      lockedFiles: [
        { path: 'tests/a.test.ts', sha256: sha256Hex(LOCKED_TEXT), bytes: LOCKED_TEXT.length },
      ],
      baseline: { gitHead: null, manifestSha256: 'm' },
      sandbox: { image: 'img', imagesByDriver: {} },
      judge: { panel: [] },
    }),
    files: [{ path: 'tests/a.test.ts', text: LOCKED_TEXT }],
  });

  beforeEach(() => {
    store = new SQLiteGoalStore(':memory:');
    cas = new MemCas();
    resume = vi.fn(async (_id: string) => true);
    reject = vi.fn(async (_id: string, _o: { runUnverified: boolean }) => true);
    approvers = { slack: ['U1'] };
    built = goodBuild;
    duringBuild = undefined;
  });

  function service(autoApprove: 'never' | 't0' = 'never') {
    const evidence = new EvidenceStore({
      cas,
      rows: store,
      allGoalIds: () => store.list().map((g) => g.id),
      terminalGoalIds: () => [],
    });
    // P28: no run on approval. `resumeAfterApproval` is a spy (a variable, so no excess-property error); tests assert it is never called.
    const runner = {
      resumeAfterApproval: resume,
      rejectAwaitingApproval: reject,
      resume: vi.fn(),
      steer: vi.fn(),
      finishReview: vi.fn(() => null),
    };
    return new GoalReviewService({
      store,
      runner,
      evidence,
      buildLock: async (goal, draft) => {
        await Promise.resolve();
        duringBuild?.(goal);
        return built(goal, draft);
      },
      channelApprovers: (p) => new Set(approvers[p] ?? []),
      autoApprove,
    });
  }

  const draftOf = (goalId: string): GoalCheckDraft => {
    const d = store.latestDraft(goalId);
    if (!d) throw new Error('no draft');
    return d;
  };

  /** A goal with `s` drafted by `by`, in `status` (default: parked in awaiting_approval). */
  function goalWith(
    s: VerifierSpec,
    by: GoalCheckDraft['draftedBy'] = 'agent',
    status: 'awaiting_approval' | 'running' = 'awaiting_approval',
  ) {
    const goal = store.create({
      userId: 'owner',
      personalityId: 'p',
      origin: 'cli',
      title: 't',
      goalText: 'g',
      ...(by === 'creator' ? { verifierSpec: s } : {}),
    });
    if (by !== 'creator') {
      store.saveDraft({
        goalId: goal.id,
        spec: s,
        draftSha256: hashOf(s),
        draftedBy: by,
        notes: null,
      });
    }
    if (status !== 'running') store.updateStatus(goal.id, status);
    return { goal, draft: draftOf(goal.id) };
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

  const card = (goalId: string, d: GoalCheckDraft, over: Record<string, unknown> = {}) => ({
    approvalId: goalChecksCardId(goalId, d),
    decision: 'allow' as const,
    decidedBy: 'U1',
    channelId: 'c',
    messageTs: '1',
    platform: 'slack',
    ...over,
  });

  it('approves the shown draft: lock, review row, audit event, raw locked bytes; starts no run (P28)', async () => {
    const { goal, draft } = goalWith(spec(STRONG));
    const lock = await service().approveDraft(approve(goal.id, draft));
    const order = store.getEvents(goal.id).map((e) => e.eventType);

    expect(store.getLock(goal.id)?.payloadSha256).toBe(lock.payloadSha256);
    expect(store.listReviews(goal.id).map((r) => r.kind)).toEqual(['approve_checks']);
    const baseline = store.listEvidence(goal.id).filter((e) => e.kind === 'baseline');
    expect(baseline).toHaveLength(1);
    // P12: the exact bytes the lock hashed, not a redacted copy.
    expect(baseline[0]?.contentSha256).toBe(sha256Hex(LOCKED_TEXT));
    expect(cas.blobs.get(baseline[0]?.contentSha256 ?? '')).toBe(LOCKED_TEXT);
    // D10: the audit event exists before the goal runs, for a human approval too.
    expect(order).toContain('checks_locked');
    expect(order).toContain('review_decided');
    // P28: only the decision is recorded; the goal stays parked until a host's sweep resumes it.
    expect(resume).not.toHaveBeenCalled();
    expect(store.get(goal.id)?.status).toBe('awaiting_approval');
  });

  it('R4 stale approval refused', async () => {
    const { goal, draft } = goalWith(spec(STRONG));
    const newer = spec(STRONG, WEAK);
    store.saveDraft({
      goalId: goal.id,
      spec: newer,
      draftSha256: hashOf(newer),
      draftedBy: 'agent',
      notes: null,
    });

    await expect(service().approveDraft(approve(goal.id, draft))).rejects.toMatchObject({
      code: 'conflict',
    });
    await expect(
      service().approveDraft(approve(goal.id, draftOf(goal.id), { draftSha256: '0'.repeat(64) })),
    ).rejects.toMatchObject({ code: 'conflict' });
    expect(store.getLock(goal.id)).toBeNull();
    expect(resume).not.toHaveBeenCalled();
  });

  it('M3: the same sha at an older rev is refused (conflict)', async () => {
    const { goal, draft } = goalWith(spec(STRONG));
    store.saveDraft({
      goalId: goal.id,
      spec: spec(STRONG),
      draftSha256: draft.draftSha256,
      draftedBy: 'agent',
      notes: null,
    });
    expect(draftOf(goal.id).rev).toBe(draft.rev + 1);
    await expect(service().approveDraft(approve(goal.id, draft))).rejects.toMatchObject({
      code: 'conflict',
    });
    expect(store.getLock(goal.id)).toBeNull();
    expect(resume).not.toHaveBeenCalled();
  });

  it('stale card refused: a rev 1 card after rev 2 was saved locks nothing', async () => {
    const { goal, draft } = goalWith(spec(STRONG));
    const newer = spec(STRONG, WEAK);
    store.saveDraft({
      goalId: goal.id,
      spec: newer,
      draftSha256: hashOf(newer),
      draftedBy: 'agent',
      notes: null,
    });

    const res = await service().decideApproval(card(goal.id, draft));
    expect(res).toMatchObject({ ok: false });
    expect(store.getLock(goal.id)).toBeNull();
  });

  it('stale card refused on the rev alone: a re-saved identical spec is still a newer draft', async () => {
    const { goal, draft } = goalWith(spec(STRONG));
    store.saveDraft({
      goalId: goal.id,
      spec: draft.spec,
      draftSha256: draft.draftSha256,
      draftedBy: 'agent',
      notes: null,
    });

    expect(await service().decideApproval(card(goal.id, draft))).toMatchObject({ ok: false });
    expect(store.getLock(goal.id)).toBeNull();
  });

  it('a card id needs the full 12-char sha prefix', async () => {
    const { goal, draft } = goalWith(spec(STRONG));
    const short = `goal-checks:${goal.id}:${draft.rev}:${draft.draftSha256.slice(0, 3)}`;
    expect(
      await service().decideApproval(card(goal.id, draft, { approvalId: short })),
    ).toMatchObject({ ok: false });
    expect(store.getLock(goal.id)).toBeNull();
  });

  it('R5 channel approver binding', async () => {
    const { goal, draft } = goalWith(spec(STRONG));
    const svc = service();
    await expect(
      svc.approveDraft(approve(goal.id, draft, { via: 'channel', platform: 'slack', actor: 'U9' })),
    ).rejects.toMatchObject({ code: 'forbidden' });
    await expect(
      svc.approveDraft(
        approve(goal.id, draft, { via: 'channel', platform: 'discord', actor: 'U1' }),
      ),
    ).rejects.toMatchObject({ code: 'forbidden' });
    expect(await svc.decideApproval(card(goal.id, draft, { decidedBy: 'U9' }))).toMatchObject({
      ok: false,
    });
    expect(store.getLock(goal.id)).toBeNull();

    expect(await svc.decideApproval(card(goal.id, draft))).toEqual({ ok: true });
    expect(store.getLock(goal.id)?.approvedVia).toBe('channel');
  });

  it('channel deny by a non-approver is refused and cancels nothing', async () => {
    const { goal, draft } = goalWith(spec(STRONG));
    const svc = service();
    expect(
      await svc.decideApproval(card(goal.id, draft, { decision: 'deny', decidedBy: 'U9' })),
    ).toMatchObject({
      ok: false,
    });
    expect(reject).not.toHaveBeenCalled();
    expect(store.listReviews(goal.id)).toEqual([]);

    expect(await svc.decideApproval(card(goal.id, draft, { decision: 'deny' }))).toEqual({
      ok: true,
    });
    expect(reject).toHaveBeenCalledWith(goal.id, { runUnverified: false });
  });

  it('P18: a channel deny always cancels, whatever the note says', async () => {
    for (const note of ['run unverified', 'do NOT run unverified', '']) {
      reject.mockClear();
      const { goal, draft } = goalWith(spec(STRONG));
      const res = await service().decideApproval(card(goal.id, draft, { decision: 'deny', note }));
      expect(res).toEqual({ ok: true });
      expect(reject).toHaveBeenCalledWith(goal.id, { runUnverified: false });
      expect(store.listReviews(goal.id).map((r) => r.kind)).toEqual(['reject_checks']);
    }
  });

  it('a channel deny with an empty note records "denied in <platform> by <actor>"', async () => {
    for (const note of ['', '   ', undefined]) {
      const { goal, draft } = goalWith(spec(STRONG));
      await service().decideApproval(
        card(goal.id, draft, { decision: 'deny', ...(note === undefined ? {} : { note }) }),
      );
      const row = store.listReviews(goal.id).find((r) => r.kind === 'reject_checks');
      expect(row?.note).toMatch(/^denied in slack by /);
    }
    const { goal, draft } = goalWith(spec(STRONG));
    await service().decideApproval(card(goal.id, draft, { decision: 'deny', note: 'too risky' }));
    expect(store.listReviews(goal.id).find((r) => r.kind === 'reject_checks')?.note).toBe(
      'too risky',
    );
  });

  it('R5 T2 never from channel', async () => {
    const { goal, draft } = goalWith(spec(STRONG, T2_CHECK));
    const svc = service();
    await expect(
      svc.approveDraft(
        approve(goal.id, draft, { via: 'channel', platform: 'slack', operator: true }),
      ),
    ).rejects.toMatchObject({ code: 'forbidden' });
    await expect(svc.approveDraft(approve(goal.id, draft))).rejects.toMatchObject({
      code: 'forbidden',
    });
    expect(store.getLock(goal.id)).toBeNull();

    const lock = await svc.approveDraft(approve(goal.id, draft, { operator: true }));
    expect(lock.tier).toBe('T2');
  });

  it('weak spec needs acknowledge', async () => {
    const { goal, draft } = goalWith(spec(WEAK));
    const svc = service();
    await expect(svc.approveDraft(approve(goal.id, draft))).rejects.toMatchObject({
      code: 'weak_spec',
    });
    expect(store.getLock(goal.id)).toBeNull();
    await svc.approveDraft(approve(goal.id, draft, { acknowledgeWeak: true }));
    expect(store.getLock(goal.id)).not.toBeNull();
  });

  describe('autoLock (no park, no resume)', () => {
    it('creator-authored T0 spec is approved at create', async () => {
      const { goal } = goalWith(spec(STRONG), 'creator', 'running');
      expect(await service().autoLock(goal.id)).toBe(true);

      const lock = store.getLock(goal.id);
      expect(lock).toMatchObject({ approvedVia: 'creator', approvedBy: 'owner' });
      expect(store.listReviews(goal.id).map((r) => `${r.kind}:${r.via}`)).toEqual([
        'approve_checks:creator',
      ]);
      expect(store.get(goal.id)?.status).toBe('running');
      expect(resume).not.toHaveBeenCalled();
    });

    it('a creator weak spec is approved with the acknowledgement recorded', async () => {
      const { goal } = goalWith(spec(WEAK), 'creator', 'running');
      expect(await service().autoLock(goal.id)).toBe(true);
      expect(store.listReviews(goal.id)[0]?.note).toContain(
        'weak spec auto-acknowledged by authoring',
      );
    });

    it('creator T1 is approved; creator T2 is left for an operator', async () => {
      const t1 = goalWith(spec(T1_CHECK), 'creator', 'running');
      expect(await service().autoLock(t1.goal.id)).toBe(true);
      const t2 = goalWith(spec(T2_CHECK), 'creator', 'running');
      expect(await service('t0').autoLock(t2.goal.id)).toBe(false);
      expect(store.getLock(t2.goal.id)).toBeNull();
    });

    it('autoApprove t0 records auto_t0 and an audit note', async () => {
      const { goal } = goalWith(spec(STRONG), 'agent', 'running');
      expect(await service('never').autoLock(goal.id)).toBe(false);
      expect(store.getLock(goal.id)).toBeNull();

      expect(await service('t0').autoLock(goal.id)).toBe(true);
      expect(store.getLock(goal.id)?.approvedVia).toBe('auto_t0');
      const review = store.listReviews(goal.id)[0];
      expect(review).toMatchObject({ kind: 'approve_checks', via: 'auto_t0' });
      expect(review?.note).toContain('autoApprove=t0');
      const event = store.getEvents(goal.id).find((e) => e.eventType === 'review_decided');
      expect(event?.payload).toMatchObject({ via: 'auto_t0', autoApprove: 't0' });
    });

    it('auto_t0 never approves T1, T2 or a weak draft', async () => {
      const svc = service('t0');
      for (const s of [spec(T1_CHECK), spec(STRONG, T2_CHECK), spec(WEAK)]) {
        const { goal } = goalWith(s, 'agent', 'running');
        expect(await svc.autoLock(goal.id)).toBe(false);
        expect(store.getLock(goal.id)).toBeNull();
      }
    });

    it('autoLock: a cancel that lands during buildLock writes no lock', async () => {
      const { goal } = goalWith(spec(STRONG), 'creator', 'running');
      duringBuild = (g) => store.updateStatus(g.id, 'cancelled');
      await expect(service().autoLock(goal.id)).rejects.toMatchObject({ code: 'bad_state' });
      expect(store.getLock(goal.id)).toBeNull();
      expect(store.get(goal.id)?.status).toBe('cancelled');
      expect(store.listReviews(goal.id)).toEqual([]);
    });

    it('autoLock: an auto_t0 cancel during buildLock writes no lock', async () => {
      const { goal } = goalWith(spec(STRONG), 'agent', 'running');
      duringBuild = (g) => store.updateStatus(g.id, 'cancelled');
      await expect(service('t0').autoLock(goal.id)).rejects.toMatchObject({ code: 'bad_state' });
      expect(store.getLock(goal.id)).toBeNull();
      expect(store.get(goal.id)?.status).toBe('cancelled');
      expect(store.listReviews(goal.id)).toEqual([]);
    });

    it('autoLock: a cancel that lands after the re-check is refused inside the lock transaction', async () => {
      const { goal } = goalWith(spec(STRONG), 'creator', 'running');
      const real = store.lockChecks.bind(store);
      vi.spyOn(store, 'lockChecks').mockImplementation((lock, opts) => {
        store.updateStatus(goal.id, 'cancelled');
        return real(lock, opts);
      });
      await expect(service().autoLock(goal.id)).rejects.toMatchObject({ code: 'bad_state' });
      expect(store.getLock(goal.id)).toBeNull();
      expect(store.get(goal.id)?.status).toBe('cancelled');
    });
  });

  it('rejectDraft goes through the runner: cancel, or run unverified', async () => {
    const a = goalWith(spec(STRONG));
    const svc = service();
    const goal = await svc.rejectDraft({
      goalId: a.goal.id,
      reason: 'wrong checks',
      runUnverified: false,
      actor: 'U1',
      via: 'web',
    });
    expect(reject).toHaveBeenCalledWith(a.goal.id, { runUnverified: false });
    expect(goal.id).toBe(a.goal.id);
    expect(store.listReviews(a.goal.id).map((r) => r.kind)).toEqual(['reject_checks']);

    const b = goalWith(spec(STRONG));
    await svc.rejectDraft({
      goalId: b.goal.id,
      reason: 'run it',
      runUnverified: true,
      actor: 'U1',
      via: 'cli',
    });
    // P28: "run unverified" is recorded (a reject_checks review) and the host sweep resumes it.
    expect(reject).toHaveBeenCalledTimes(1);
    expect(store.getLock(b.goal.id)).toBeNull();
    expect(store.listReviews(b.goal.id).map((r) => r.kind)).toEqual(['reject_checks']);
    expect(store.get(b.goal.id)?.status).toBe('awaiting_approval');
  });

  it('rejectDraft records nothing when the goal is no longer parked', async () => {
    const { goal } = goalWith(spec(STRONG));
    reject.mockResolvedValue(false);
    await expect(
      service().rejectDraft({
        goalId: goal.id,
        reason: 'x',
        runUnverified: false,
        actor: 'U1',
        via: 'web',
      }),
    ).rejects.toMatchObject({ code: 'bad_state' });
    expect(store.listReviews(goal.id)).toEqual([]);
  });

  it('rejectDraft with run-unverified is refused once the checks are locked', async () => {
    const { goal, draft } = goalWith(spec(STRONG));
    await service().approveDraft(approve(goal.id, draft));
    await expect(
      service().rejectDraft({
        goalId: goal.id,
        reason: 'x',
        runUnverified: true,
        actor: 'U1',
        via: 'web',
      }),
    ).rejects.toMatchObject({ code: 'bad_state' });
    expect(reject).not.toHaveBeenCalled();
  });

  it('refuses to act on a goal that is not awaiting approval', async () => {
    const { goal, draft } = goalWith(spec(STRONG));
    store.updateStatus(goal.id, 'running');
    await expect(service().approveDraft(approve(goal.id, draft))).rejects.toMatchObject({
      code: 'bad_state',
    });
  });

  describe('lock integrity', () => {
    it('refuses a built lock whose files differ from payload.lockedFiles', async () => {
      const { goal, draft } = goalWith(spec(STRONG));
      built = (g, d) => ({
        ...goodBuild(g, d),
        files: [{ path: 'tests/a.test.ts', text: 'tampered' }],
      });
      await expect(service().approveDraft(approve(goal.id, draft))).rejects.toMatchObject({
        code: 'lock_mismatch',
      });
      built = (g, d) => ({ ...goodBuild(g, d), files: [] });
      await expect(service().approveDraft(approve(goal.id, draft))).rejects.toMatchObject({
        code: 'lock_mismatch',
      });
      expect(store.getLock(goal.id)).toBeNull();
      expect(store.listEvidence(goal.id)).toEqual([]);
    });

    it('refuses a payload whose hash or spec does not match', async () => {
      const { goal, draft } = goalWith(spec(STRONG));
      built = (g, d) => ({ ...goodBuild(g, d), sha256: '0'.repeat(64) });
      await expect(service().approveDraft(approve(goal.id, draft))).rejects.toMatchObject({
        code: 'lock_mismatch',
      });
      built = (g, d) => goodBuild(g, { ...d, spec: spec(STRONG, WEAK) });
      await expect(service().approveDraft(approve(goal.id, draft))).rejects.toMatchObject({
        code: 'lock_mismatch',
      });
      expect(store.getLock(goal.id)).toBeNull();
    });

    it('N9d/N9e: refuses a built lock for another tier or another goal', async () => {
      const { goal, draft } = goalWith(spec(STRONG));
      built = (g, d) => {
        const b = goodBuild(g, d);
        const payload = { ...b.payload, tier: 'T1' as const };
        return { ...b, payload, sha256: sha256Hex(canonicalJson(payload)) };
      };
      await expect(service().approveDraft(approve(goal.id, draft))).rejects.toMatchObject({
        code: 'lock_mismatch',
        message: expect.stringContaining('tier'),
      });
      built = (g, d) => {
        const b = goodBuild(g, d);
        const payload = { ...b.payload, goalId: 'other-goal' };
        return { ...b, payload, sha256: sha256Hex(canonicalJson(payload)) };
      };
      await expect(service().approveDraft(approve(goal.id, draft))).rejects.toMatchObject({
        code: 'lock_mismatch',
        message: expect.stringContaining('another goal'),
      });
      expect(store.getLock(goal.id)).toBeNull();
      expect(store.listEvidence(goal.id)).toEqual([]);
    });

    it('a reject or newer draft that lands while the lock is built wins, and stores no bytes', async () => {
      const a = goalWith(spec(STRONG));
      duringBuild = (g) => store.updateStatus(g.id, 'running');
      await expect(service().approveDraft(approve(a.goal.id, a.draft))).rejects.toMatchObject({
        code: 'bad_state',
      });
      expect(store.getLock(a.goal.id)).toBeNull();
      expect(store.listEvidence(a.goal.id)).toEqual([]);

      const b = goalWith(spec(STRONG));
      const newer = spec(STRONG, WEAK);
      duringBuild = (g) =>
        store.saveDraft({
          goalId: g.id,
          spec: newer,
          draftSha256: hashOf(newer),
          draftedBy: 'agent',
          notes: null,
        });
      await expect(service().approveDraft(approve(b.goal.id, b.draft))).rejects.toMatchObject({
        code: 'conflict',
      });
      expect(store.getLock(b.goal.id)).toBeNull();
      expect(store.listEvidence(b.goal.id)).toEqual([]);
    });

    it('a cancel that lands after the re-check is caught inside the lock transaction', async () => {
      const { goal, draft } = goalWith(spec(STRONG));
      const real = store.lockChecks.bind(store);
      vi.spyOn(store, 'lockChecks').mockImplementation((lock, opts) => {
        store.cancelAwaitingApproval(goal.id);
        return real(lock, opts);
      });
      await expect(service().approveDraft(approve(goal.id, draft))).rejects.toMatchObject({
        code: 'bad_state',
      });
      expect(store.getLock(goal.id)).toBeNull();
      expect(store.get(goal.id)?.status).toBe('cancelled');
      expect(resume).not.toHaveBeenCalled();
    });

    it('two concurrent approvals: one locks, the other gets a conflict (card: ok false)', async () => {
      const { goal, draft } = goalWith(spec(STRONG));
      const svc = service();
      const results = await Promise.allSettled([
        svc.approveDraft(approve(goal.id, draft)),
        svc.approveDraft(approve(goal.id, draft)),
      ]);
      expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
      const lost = results.find((r) => r.status === 'rejected');
      expect(lost?.status === 'rejected' && lost.reason).toBeInstanceOf(ReviewServiceError);
      expect(lost?.status === 'rejected' && lost.reason.code).toBe('conflict');
    });
  });

  it('approving again is idempotent: no second lock, no run started', async () => {
    const { goal, draft } = goalWith(spec(STRONG));
    const svc = service();
    const first = await svc.approveDraft(approve(goal.id, draft));
    const again = await svc.approveDraft(approve(goal.id, draft));
    expect(again.payloadSha256).toBe(first.payloadSha256);
    expect(resume).not.toHaveBeenCalled();
    expect(store.listReviews(goal.id)).toHaveLength(1);
    expect(store.listEvidence(goal.id).filter((e) => e.kind === 'baseline')).toHaveLength(1);
  });

  describe('reopen', () => {
    it('records a false-done signal on a completed goal and leaves it completed', () => {
      const { goal } = goalWith(spec(STRONG), 'agent', 'running');
      store.updateStatus(goal.id, 'completed', { completedAt: 1 });
      const out = service().reopen({ goalId: goal.id, reason: 'tests were not run', actor: 'U1' });

      expect(out.status).toBe('completed');
      expect(store.listReviews(goal.id)).toMatchObject([
        { kind: 'reopen', note: 'tests were not run', decidedBy: 'U1' },
      ]);
      const event = store.getEvents(goal.id).find((e) => e.eventType === 'review_decided');
      expect(event?.payload).toMatchObject({ kind: 'reopen', actor: 'U1' });
    });

    it('refuses any other status', () => {
      const { goal } = goalWith(spec(STRONG), 'agent', 'running');
      expect(() => service().reopen({ goalId: goal.id, reason: 'x', actor: 'U1' })).toThrowError(
        expect.objectContaining({ code: 'bad_state' }),
      );
      expect(store.listReviews(goal.id)).toEqual([]);
    });

    it('N8b: refuses exhausted, failed and cancelled goals, recording nothing', () => {
      for (const status of ['exhausted', 'failed', 'cancelled'] as const) {
        const { goal } = goalWith(spec(STRONG), 'agent', 'running');
        store.updateStatus(goal.id, status);
        expect(() => service().reopen({ goalId: goal.id, reason: 'x', actor: 'U1' })).toThrowError(
          expect.objectContaining({ code: 'bad_state' }),
        );
        expect(store.listReviews(goal.id)).toEqual([]);
        expect(store.getEvents(goal.id).some((e) => e.eventType === 'review_decided')).toBe(false);
      }
    });

    it('P15: a second reopen is refused; one review_decided reopen event', () => {
      const { goal } = goalWith(spec(STRONG), 'agent', 'running');
      store.updateStatus(goal.id, 'completed', { completedAt: 1 });
      const svc = service();
      svc.reopen({ goalId: goal.id, reason: 'first', actor: 'U1' });
      expect(() => svc.reopen({ goalId: goal.id, reason: 'second', actor: 'U2' })).toThrowError(
        expect.objectContaining({ code: 'bad_state' }),
      );
      expect(store.listReviews(goal.id).filter((r) => r.kind === 'reopen')).toHaveLength(1);
      const events = store.getEvents(goal.id).filter((e) => e.eventType === 'review_decided');
      expect(events).toHaveLength(1);
      expect(events[0]?.payload).toMatchObject({ kind: 'reopen', actor: 'U1' });
    });

    it('P15: the store refuses a second reopen row (a racing process passes the service check)', () => {
      const { goal } = goalWith(spec(STRONG), 'agent', 'running');
      store.updateStatus(goal.id, 'completed', { completedAt: 1 });
      const svc = service();
      const real = store.listReviews.bind(store);
      // Simulate the race: the service's pre-check sees no reopen row although another process wrote one.
      store.recordReview(goal.id, null, {
        kind: 'reopen',
        note: 'other',
        decidedBy: 'U9',
        via: 'cli',
      });
      vi.spyOn(store, 'listReviews').mockReturnValueOnce([]);
      expect(() => svc.reopen({ goalId: goal.id, reason: 'late', actor: 'U1' })).toThrowError(
        expect.objectContaining({ code: 'bad_state' }),
      );
      expect(real(goal.id).filter((r) => r.kind === 'reopen')).toHaveLength(1);
    });

    it('only the duplicate-reopen UNIQUE failure becomes bad_state; any other store error is rethrown', () => {
      const { goal } = goalWith(spec(STRONG), 'agent', 'running');
      store.updateStatus(goal.id, 'completed', { completedAt: 1 });
      vi.spyOn(store, 'recordReview').mockImplementationOnce(() => {
        throw new Error('NOT NULL constraint failed: goal_reviews.note');
      });
      expect(() => service().reopen({ goalId: goal.id, reason: 'x', actor: 'U1' })).toThrowError(
        'NOT NULL constraint failed',
      );
    });
  });
});
