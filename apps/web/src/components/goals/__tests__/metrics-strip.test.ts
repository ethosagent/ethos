// @vitest-environment jsdom
//
// Task F2: the metrics strip on the Goals page shows the same numbers as `ethos goals metrics`
// (apps/ethos/src/lib/goal-metrics-cli.ts), and stays out of the way when there is nothing to show.

import type { VerifierMetricsWire } from '@ethosagent/web-contracts';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const metricsCall = vi.fn();
vi.mock('../../../rpc', () => ({ rpc: { goals: { metrics: (a: unknown) => metricsCall(a) } } }));

const { GoalMetricsStrip, MetricsStrip } = await import('../MetricsStrip');

const M: VerifierMetricsWire = {
  window: { since: '2026-03-01T00:00:00.000Z', until: '2026-03-31T00:00:00.000Z' },
  completed: 4,
  completedByLevel: {
    verified: 2,
    verified_host: 0,
    human: 0,
    unverified: 1,
    legacy: 0,
    pre_verifier: 1,
  },
  falseDone: 1,
  falseDoneRate: 0.25,
  falseDoneRateByLevel: { verified: 0.5, unverified: 0 },
  goalsWithExecutableCheck: 3,
  eligibleGoals: 4,
  executableCheckShare: 0.75,
  reviewMinutes: { count: 2, p50: 2, p90: 10 },
  approvalMinutes: { count: 0, p50: null, p90: null },
  contestedRate: 0.1,
  weakSpecShare: 0.5,
  testInfraFlagRate: 0,
  lockViolations: 0,
  verifySpendUsd: 1.5,
};

let container: HTMLDivElement;
let root: Root;
beforeEach(() => {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  metricsCall.mockReset();
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

const text = () => container.textContent ?? '';

describe('MetricsStrip', () => {
  it('shows false done as reopens of completed, with the per-level rates', () => {
    act(() => root.render(createElement(MetricsStrip, { metrics: M })));
    expect(text()).toContain('False done');
    expect(text()).toContain('1 of 4 (25.0%)');
    expect(text()).toContain('verified 50.0%');
    expect(text()).toContain('3 of 4 (75.0%)');
    expect(text()).toContain('p50 2, p90 10');
    expect(text()).toContain('$1.50');
  });

  it('says none for a window with no reviews or approvals', () => {
    act(() => root.render(createElement(MetricsStrip, { metrics: M })));
    expect(text()).toContain('Approval minutes');
    expect(text()).toContain('none');
  });

  it('renders nothing when no goal completed and none was eligible', () => {
    const empty = { ...M, completed: 0, eligibleGoals: 0, falseDone: 0, falseDoneRate: 0 };
    act(() => root.render(createElement(MetricsStrip, { metrics: empty })));
    expect(text()).toBe('');
  });
});

describe('GoalMetricsStrip', () => {
  const wrap = (el: ReturnType<typeof createElement>) =>
    createElement(QueryClientProvider, { client: new QueryClient() }, el);

  it('asks for the last 30 days and renders the answer', async () => {
    metricsCall.mockResolvedValue(M);
    await act(async () => root.render(wrap(createElement(GoalMetricsStrip))));
    await vi.waitFor(() => expect(text()).toContain('1 of 4 (25.0%)'));
    expect(metricsCall).toHaveBeenCalledWith({ sinceDays: 30 });
  });

  it('renders nothing when the server has no metrics (NOT_CONFIGURED)', async () => {
    metricsCall.mockRejectedValue(new Error('NOT_CONFIGURED'));
    await act(async () => root.render(wrap(createElement(GoalMetricsStrip))));
    await vi.waitFor(() => expect(metricsCall).toHaveBeenCalled());
    await act(async () => {});
    expect(text()).toBe('');
  });
});
