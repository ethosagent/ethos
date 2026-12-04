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

vi.mock('../../features/goals/api/queries', () => ({
  useGoalDetail: () => ({
    isLoading: false,
    error: null,
    data: {
      goal: {
        id: 'g1',
        personalityId: 'p',
        status: 'awaiting_approval',
        title: 't',
        outputMd: null,
        outputPartial: null,
        errorText: null,
      },
      events: [],
      attempts: [],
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
  useReopenGoal: mutation,
}));
vi.mock('../../features/goals/api/evidence', () => ({
  useGoalEvidence: () => ({ data: undefined }),
  useEvidenceBlob: () => null,
  wasReopened: () => false,
}));
vi.mock('../../features/sandboxes/api/queries', () => ({ useSandboxExists: () => false }));
vi.mock('../../features/goals/components/GoalAskPanel', () => ({ GoalAskPanel: () => null }));
vi.mock('../../features/goals/components/GoalSpend', () => ({ GoalSpend: () => null }));
vi.mock('../../features/sandboxes/components/ActivityPanel', () => ({ ActivityPanel: () => null }));
vi.mock('../../components/goals/ExecutionGraph', () => ({ ExecutionGraph: () => null }));
vi.mock('../../components/goals/GoalChecks', () => ({ GoalChecks: () => null }));
vi.mock('../../components/goals/GoalOutputModal', () => ({ GoalOutputModal: () => null }));
vi.mock('../../components/goals/VerificationBadge', () => ({ VerificationBadge: () => null }));

const { GoalDetail } = await import('../GoalDetail');

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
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
