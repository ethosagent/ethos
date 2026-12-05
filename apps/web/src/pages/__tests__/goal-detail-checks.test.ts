// @vitest-environment jsdom
//
// GoalDetail's approval slot: a parked goal whose drafted checks fail to load (or do not exist yet)
// shows `ChecksUnavailable`, never an empty gap. Hooks are stubbed; the page wiring is what is pinned.
// A `.test.ts` with createElement because the root vitest glob runs only `*.test.ts`.

import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

Object.defineProperty(window, 'matchMedia', {
  writable: true,
  value: (query: string) => ({
    matches: false,
    media: query,
    onchange: null,
    addListener: () => {},
    removeListener: () => {},
    addEventListener: () => {},
    removeEventListener: () => {},
    dispatchEvent: () => false,
  }),
});
globalThis.ResizeObserver = class {
  observe() {}
  unobserve() {}
  disconnect() {}
};

vi.mock('react-router-dom', () => ({
  useParams: () => ({ goalId: 'g1' }),
  useNavigate: () => vi.fn(),
  Link: ({ children }: { children?: unknown }) => children,
}));

const checks = vi.fn();
const mutation = () => ({ mutate: vi.fn(), isPending: false });
const reopenMutate = vi.fn();
// The goal the page loads; each case sets its status and events.
const detail = {
  status: 'awaiting_approval',
  events: [] as unknown[],
  attempts: [] as unknown[],
};
const evidenceRows = [{ id: 'e1', producer: 'runner' }];

vi.mock('../../features/goals/api/queries', () => ({
  useGoalDetail: () => ({
    isLoading: false,
    error: null,
    data: {
      goal: {
        id: 'g1',
        personalityId: 'p',
        status: detail.status,
        title: 't',
        outputMd: null,
        outputPartial: null,
        errorText: null,
      },
      events: detail.events,
      attempts: detail.attempts,
    },
  }),
}));
vi.mock('../../features/goals/api/mutations', () => ({
  useGoalCancel: mutation,
  useGoalResume: mutation,
  useGoalSteer: mutation,
}));
vi.mock('../../features/goals/api/verifier', () => ({
  useGoalChecks: () => checks(),
  useApproveChecks: mutation,
  useEditChecks: mutation,
  useRejectChecks: mutation,
  useDecideReview: mutation,
  useGoalReview: () => ({ data: undefined, isError: false }),
  useReopenGoal: () => ({ mutate: reopenMutate, isPending: false }),
}));
// `wasReopened` stays real: the page must hide Reopen from the goal's own events.
vi.mock('../../features/goals/api/evidence', async (orig) => ({
  ...(await orig<typeof import('../../features/goals/api/evidence')>()),
  useGoalEvidence: (_id: string, enabled: boolean) => ({
    data: enabled ? { rows: evidenceRows } : undefined,
  }),
  useEvidenceBlob: () => null,
}));
vi.mock('../../features/sandboxes/api/queries', () => ({ useSandboxExists: () => false }));
vi.mock('../../features/goals/components/GoalAskPanel', () => ({ GoalAskPanel: () => null }));
vi.mock('../../features/goals/components/GoalSpend', () => ({ GoalSpend: () => null }));
vi.mock('../../features/sandboxes/components/ActivityPanel', () => ({ ActivityPanel: () => null }));
vi.mock('../../components/goals/DraftChecksButton', () => ({
  DraftChecksButton: ({ goal }: { goal: { id: string; status: string } }) =>
    createElement('i', { 'data-testid': 'draft-checks', 'data-goal': `${goal.id}:${goal.status}` }),
}));
vi.mock('../../components/goals/ExecutionGraph', () => ({ ExecutionGraph: () => null }));
vi.mock('../../components/goals/GoalChecks', () => ({ GoalChecks: () => null }));
vi.mock('../../components/goals/GoalOutputModal', () => ({ GoalOutputModal: () => null }));
vi.mock('../../components/goals/VerificationBadge', () => ({ VerificationBadge: () => null }));

const { GoalDetail } = await import('../GoalDetail');

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  detail.status = 'awaiting_approval';
  detail.events = [];
  detail.attempts = [];
  reopenMutate.mockReset();
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

const unavailable = () => container.querySelector('[data-testid="checks-unavailable"]');
const render = () => act(() => root.render(createElement(GoalDetail)));

describe('GoalDetail awaiting approval', () => {
  it('a failed checks load shows ChecksUnavailable with the error', () => {
    checks.mockReturnValue({ isError: true, error: new Error('boom'), data: undefined });
    render();
    expect(unavailable()?.textContent).toContain('boom');
    expect(container.querySelector('[data-testid="check-approval"]')).toBeNull();
  });

  it('a goal with no draft yet shows ChecksUnavailable without an error', () => {
    checks.mockReturnValue({ isError: false, error: null, data: { draft: null } });
    render();
    expect(unavailable()?.textContent).toContain('No drafted checks yet');
  });
});

describe('GoalDetail draft checks', () => {
  it('mounts DraftChecksButton for the goal it shows', () => {
    detail.status = 'interrupted';
    checks.mockReturnValue({ isError: false, error: null, data: { draft: null } });
    render();
    expect(container.querySelector('[data-testid="draft-checks"]')?.getAttribute('data-goal')).toBe(
      'g1:interrupted',
    );
  });

  it('shows "No checks were proposed" from the goal events after a drafting turn that proposed nothing (I1)', () => {
    detail.status = 'interrupted';
    detail.events = [
      { id: 1, goalId: 'g1', seq: 1, eventType: 'plan_start', payload: {}, createdAt: 1 },
      {
        id: 2,
        goalId: 'g1',
        seq: 2,
        eventType: 'checks_drafted',
        payload: { skipped: 'none_proposed' },
        createdAt: 2,
      },
    ] as never;
    checks.mockReturnValue({ isError: false, error: null, data: { draft: null } });
    render();
    expect(container.querySelector('[data-testid="no-checks-proposed"]')).not.toBeNull();
    detail.events = [];
    render();
    expect(container.querySelector('[data-testid="no-checks-proposed"]')).toBeNull();
  });
});

// The evidence page is mounted by GoalDetail itself; the hooks are stubbed, the page is real.
describe('GoalDetail evidence page', () => {
  const lock = {
    goalId: 'g1',
    payload: { spec: { version: 1, checks: [], rubric: [], threshold: 0.8 } },
    payloadSha256: 'f00dfeed'.repeat(8),
    approvedBy: 'web',
    approvedVia: 'web',
    tier: 'T1',
    approvedAt: Date.UTC(2026, 11, 1),
  };
  const withLock = (facts: Record<string, string[]> = {}) =>
    checks.mockReturnValue({ isError: false, error: null, data: { lock, draft: null, facts } });
  const page = () => container.querySelector('[data-testid="evidence-page"]');
  const button = (label: string) =>
    [...container.querySelectorAll('button')].find((b) => b.textContent?.trim() === label);
  const reopenEvent = {
    id: 9,
    goalId: 'g1',
    seq: 9,
    eventType: 'review_decided',
    payload: { kind: 'reopen' },
    createdAt: 1,
  };

  it('a completed locked goal mounts the page, and Confirm reopen sends the reason', () => {
    detail.status = 'completed';
    withLock();
    render();
    expect(page()).not.toBeNull();
    act(() => button('Reopen (not actually done)')?.click());
    const input = container.querySelector<HTMLInputElement>('[data-testid="reopen-reason"]');
    const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
    act(() => {
      set?.call(input, 'tests were skipped');
      input?.dispatchEvent(new Event('input', { bubbles: true }));
    });
    act(() => button('Confirm reopen')?.click());
    expect(reopenMutate).toHaveBeenCalledWith('tests were skipped');
  });

  it('a reopen event on the goal hides the button (P15)', () => {
    detail.status = 'completed';
    detail.events = [reopenEvent];
    withLock();
    render();
    expect(page()).not.toBeNull();
    expect(button('Reopen (not actually done)')).toBeUndefined();
    expect(page()?.textContent).toContain('Reopened');
  });

  it('a needs_review goal mounts the page, so the first look records review_started', () => {
    detail.status = 'needs_review';
    withLock();
    render();
    expect(page()).not.toBeNull();
    // Reopen is for a completed goal only.
    expect(button('Reopen (not actually done)')).toBeUndefined();
  });

  it('a running goal, or one with no lock, mounts no page', () => {
    detail.status = 'running';
    withLock();
    render();
    expect(page()).toBeNull();
    act(() => root.unmount());
    root = createRoot(container);
    detail.status = 'completed';
    checks.mockReturnValue({ isError: false, error: null, data: { lock: null, draft: null } });
    render();
    expect(page()).toBeNull();
  });

  it('passes the describeCheck facts from goals.checks.get to the rows', () => {
    detail.status = 'completed';
    detail.attempts = [
      {
        id: 'a1',
        goalId: 'g1',
        n: 1,
        verdict: {
          score: 1,
          flags: [],
          perCriterion: [{ id: 'build', pass: true, evidence: 'exit 0', status: 'pass' }],
        },
      },
    ];
    withLock({ build: ['runs: pnpm test'] });
    render();
    expect(container.querySelector('[data-testid="criterion-build"]')?.textContent).toContain(
      'runs: pnpm test',
    );
  });

  it('a Judge Verdict line links to its criterion row on the page', () => {
    detail.status = 'completed';
    detail.attempts = [
      {
        id: 'a1',
        goalId: 'g1',
        n: 1,
        verdict: {
          score: 1,
          flags: [],
          perCriterion: [{ id: 'build', pass: true, evidence: 'exit 0', status: 'pass' }],
        },
      },
    ];
    withLock();
    render();
    const target = container.querySelector<HTMLElement>('[data-testid="criterion-build"]');
    const scroll = vi.fn();
    if (target) target.scrollIntoView = scroll;
    act(() => container.querySelector<HTMLElement>('[data-testid="verdict-link-build"]')?.click());
    expect(scroll).toHaveBeenCalled();
  });
});
