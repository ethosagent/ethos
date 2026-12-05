import { type CancelDecision, ReviewGoalStore } from '@ethosagent/goal-store/review';
import type { ExecutableCheck, Goal, GoalCheckDraft, VerifierSpec } from '@ethosagent/types';
import { beforeEach, type Mock, vi } from 'vitest';
import { canonicalJson, sha256Hex } from '../canonical';
import { EvidenceStore } from '../evidence-store';
import { buildLockPayload } from '../lock';
import { type BuiltLock, GoalReviewService, goalChecksCardId } from '../review-service';

export const STRONG: ExecutableCheck = {
  id: 'c1',
  kind: 'command',
  description: 'build prints ok',
  run: 'pnpm build',
  stdout: { op: 'contains', value: 'ok' },
};

export const WEAK: ExecutableCheck = {
  id: 'w1',
  kind: 'command',
  description: 'build exits 0',
  run: 'pnpm build',
};

export const T1_CHECK: ExecutableCheck = {
  id: 'n1',
  kind: 'command',
  description: 'fetches a page',
  run: 'curl -s https://example.com',
  network: 'egress',
  stdout: { op: 'contains', value: 'Example' },
};

export const T2_CHECK: ExecutableCheck = {
  id: 's1',
  kind: 'sql',
  description: 'row exists',
  driver: 'sqlite',
  // biome-ignore lint/suspicious/noTemplateCurlyInString: a secret reference, not a template
  dsn: '${secrets:DB}',
  query: 'select 1',
  expect: { op: 'equals', value: '1' },
};

export const spec = (...checks: ExecutableCheck[]): VerifierSpec => ({
  version: 1,
  checks,
  rubric: [],
  threshold: 0.8,
});

export const hashOf = (s: VerifierSpec) => sha256Hex(canonicalJson(s));

export const LOCKED_TEXT = 'const KEY = "AKIAIOSFODNN7EXAMPLE";\nit("a");\n';

export class MemCas {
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

export type Resume = Mock<(id: string) => Promise<boolean>>;

export let store: ReviewGoalStore;

export let cas: MemCas;

export let resume: Resume;

export let reject: Mock<
  (id: string, o: { runUnverified: boolean; decision?: CancelDecision }) => Promise<boolean>
>;

export let approvers: Record<string, string[]>;

export let built: (goal: Goal, draft: GoalCheckDraft) => BuiltLock;

export let duringBuild: ((goal: Goal) => void) | undefined;

export const goodBuild = (goal: Goal, draft: GoalCheckDraft): BuiltLock => ({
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

export function service(autoApprove: 'never' | 't0' = 'never') {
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

export const draftOf = (goalId: string): GoalCheckDraft => {
  const d = store.latestDraft(goalId);
  if (!d) throw new Error('no draft');
  return d;
};

/** A goal with `s` drafted by `by`, in `status` (default: parked in awaiting_approval). */
export function goalWith(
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

export const approve = (goalId: string, d: GoalCheckDraft, over = {}) => ({
  goalId,
  rev: d.rev,
  draftSha256: d.draftSha256,
  actor: 'U1',
  via: 'web' as const,
  operator: false,
  acknowledgeWeak: false,
  ...over,
});

export const card = (goalId: string, d: GoalCheckDraft, over: Record<string, unknown> = {}) => ({
  approvalId: goalChecksCardId(goalId, d),
  decision: 'allow' as const,
  decidedBy: 'U1',
  channelId: 'c',
  messageTs: '1',
  platform: 'slack',
  ...over,
});

export const setBuilt = (v: (goal: Goal, draft: GoalCheckDraft) => BuiltLock): void => {
  built = v;
};

export const setDuringBuild = (v: ((goal: Goal) => void) | undefined): void => {
  duringBuild = v;
};

export function useReviewHarness(): void {
  beforeEach(() => {
    store = new ReviewGoalStore(':memory:');
    cas = new MemCas();
    resume = vi.fn(async (_id: string) => true);
    // Emulates `GoalRunner.rejectAwaitingApproval`: the same conditional cancel of a parked goal.
    reject = vi.fn(async (id: string, o: { runUnverified: boolean; decision?: CancelDecision }) =>
      o.decision ? store.cancelWithDecision(id, o.decision) : store.cancelAwaitingApproval(id),
    );
    approvers = { slack: ['U1'] };
    built = goodBuild;
    duringBuild = undefined;
  });
}
