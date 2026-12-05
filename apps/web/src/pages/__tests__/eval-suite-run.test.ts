// @vitest-environment jsdom
//
// plan 02 G1 (T9b, U25): Lab → Eval → Suites starts, watches and cancels a
// suite run, as `ethos eval suite run` does. "Run suite" opens a confirm
// dialog with the CLI defaults and the budget cap (D-b); nothing starts
// without it. The button is disabled, with the reason shown, while a run is
// active or Docker is down (D-a, D-c). A running run shows its attempts and
// spend with a Cancel button (D-d, D-e); a settled run shows its result and
// the U14 preview.

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { App as AntApp } from 'antd';
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

Reflect.set(globalThis, 'IS_REACT_ACT_ENVIRONMENT', true);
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

const suiteList = vi.fn();
const trend = vi.fn();
const runState = vi.fn();
const start = vi.fn();
const progress = vi.fn();
const cancel = vi.fn();

vi.mock('../../rpc', () => ({
  rpc: {
    eval: { list: vi.fn(), start: vi.fn(), get: vi.fn(), output: vi.fn() },
    evalSuite: {
      list: suiteList,
      trend,
      compare: vi.fn(),
      getRun: vi.fn(),
      runState,
      start,
      progress,
      cancel,
    },
  },
}));
vi.mock('../../features/renderers/echarts-block', () => ({
  default: () => createElement('div', { className: 'chart-stub' }),
}));

const { Eval } = await import('../Eval');

const defaults = {
  suites: ['engineer', 'coach'],
  split: 'all' as const,
  attempts: 1,
  budgetUsd: 2.5,
  concurrency: 4,
  maxConcurrency: 16,
  sampleSeed: 'ethos-eval-cli-v1',
};
const dockerUp = { available: true, cause: null, action: null };

const running = {
  runId: 'a1',
  state: 'running' as const,
  cancelRequested: false,
  spec: {
    suites: ['engineer'],
    split: 'all' as const,
    attempts: 1,
    budgetUsd: 2.5,
    concurrency: 4,
    sample: null,
  },
  plannedAttempts: 10,
  completedAttempts: 4,
  spentUsd: 0.8,
  startedAt: 1,
  finishedAt: null,
  result: null,
  error: null,
};

const finished = {
  ...running,
  state: 'finished' as const,
  completedAttempts: 10,
  spentUsd: 1.9,
  finishedAt: 2,
  result: {
    run: {
      runId: 'a1',
      trigger: 'api' as const,
      status: 'completed' as const,
      startedAt: 1,
      finishedAt: 2,
      budgetUsd: 2.5,
      spentUsd: 1.9,
      plannedAttempts: 10,
      fingerprintKey: 'k',
      infraErrorRate: 0,
      perSuite: [
        {
          suiteId: 'engineer',
          split: 'all',
          status: 'valid',
          tasks: 10,
          pass1: 0.7,
          ci95: [0.6, 0.8] as [number, number],
        },
      ],
      alerts: [],
    },
    invalid: false,
    comparison: [
      {
        suiteId: 'engineer',
        baselineRunId: 'w1',
        paired: {
          tasks: 10,
          delta: -0.2,
          ci95: [-0.3, -0.1] as [number, number],
          before: 0.9,
          now: 0.7,
        },
        severity: 'hard' as const,
        changed: [],
        verdict: 'would alert (hard)',
      },
    ],
  },
};

let root: Root;
let host: HTMLElement;

async function settle() {
  for (let i = 0; i < 8; i++) {
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });
  }
}

async function mount() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  await act(async () => {
    root.render(
      createElement(
        QueryClientProvider,
        { client },
        createElement(
          AntApp,
          null,
          createElement(MemoryRouter, { initialEntries: ['/eval'] }, createElement(Eval)),
        ),
      ),
    );
  });
  await settle();
}

const runButton = () =>
  [...host.querySelectorAll<HTMLButtonElement>('.eval-suite-actions button')].find((b) =>
    b.textContent?.includes('Run suite'),
  );

async function click(el: Element | null | undefined) {
  await act(async () => {
    el?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
  });
  await settle();
}

const bodyButton = (label: string) =>
  [...document.querySelectorAll<HTMLButtonElement>('button')].find(
    (b) => b.textContent?.trim() === label,
  );

beforeEach(() => {
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  suiteList.mockResolvedValue({
    suites: [
      {
        suiteId: 'engineer',
        source: 'builtin',
        personality: 'engineer',
        version: '1',
        tasks: { train: 8, heldout: 2 },
        personalityInstalled: true,
        loadError: null,
        taskCounts: { flaky: 0, saturated: 0, retired: 0 },
        latest: null,
      },
    ],
  });
  trend.mockResolvedValue({
    suiteId: 'engineer',
    runs: [],
    latestAlert: null,
    taskCounts: { flaky: 0, saturated: 0, retired: 0 },
  });
  runState.mockResolvedValue({ defaults, docker: dockerUp, active: null });
  start.mockResolvedValue({ runId: 'a1' });
  progress.mockResolvedValue({ progress: running });
  cancel.mockResolvedValue({ progress: { ...running, cancelRequested: true } });
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  document.body.innerHTML = '';
  vi.clearAllMocks();
});

describe('Run suite: the confirm dialog (D-b)', () => {
  it('shows the suites, split, attempts, sample, concurrency and the budget cap; nothing starts before Start run', async () => {
    await mount();
    const button = runButton();
    expect(button?.disabled).toBe(false);
    await click(button);
    const dialog = document.querySelector('.ant-modal')?.textContent ?? '';
    expect(dialog).toContain('engineer');
    expect(dialog).toContain('Split');
    expect(dialog).toContain('Attempts');
    expect(dialog).toContain('Sample');
    expect(dialog).toContain('Concurrency');
    expect(dialog).toContain('This run can spend up to $2.50');
    expect(start).not.toHaveBeenCalled();

    await click(bodyButton('Start run'));
    expect(start).toHaveBeenCalledWith({
      suites: ['engineer'],
      split: 'all',
      attempts: 1,
      budgetUsd: 2.5,
      concurrency: 4,
    });
  });

  it('Cancel in the dialog starts nothing', async () => {
    await mount();
    await click(runButton());
    await click(bodyButton('Cancel'));
    expect(start).not.toHaveBeenCalled();
  });
});

describe('Run suite: disabled with the reason (D-a, D-c)', () => {
  it('Docker down: disabled, and the runner refusal text is shown', async () => {
    runState.mockResolvedValue({
      defaults,
      docker: {
        available: false,
        cause: 'Docker is not available',
        action: 'Start Docker, then start the run again.',
      },
      active: null,
    });
    await mount();
    expect(runButton()?.disabled).toBe(true);
    const actions = host.querySelector('.eval-suite-actions')?.textContent ?? '';
    expect(actions).toContain('Docker is not available');
    expect(actions).toContain('Start Docker, then start the run again.');
  });

  it('a run active: disabled, naming the run', async () => {
    runState.mockResolvedValue({ defaults, docker: dockerUp, active: running });
    await mount();
    expect(runButton()?.disabled).toBe(true);
    expect(host.querySelector('.eval-suite-actions')?.textContent).toContain(
      'An eval run is already in progress (run a1)',
    );
  });
});

describe('Run suite: progress and result (D-d, D-e)', () => {
  it('the progress panel shows attempts and spend against the cap, and Cancel aborts it', async () => {
    runState.mockResolvedValue({ defaults, docker: dockerUp, active: running });
    await mount();
    const panel = host.querySelector('.eval-suite-run')?.textContent ?? '';
    expect(progress).toHaveBeenCalledWith({ runId: 'a1' });
    expect(panel).toContain('4/10 attempts');
    expect(panel).toContain('$0.80 of $2.50');
    await click(bodyButton('Cancel run'));
    expect(cancel).toHaveBeenCalledWith({ runId: 'a1' });
  });

  it('the result panel shows the scores and the U14 preview', async () => {
    runState.mockResolvedValue({ defaults, docker: dockerUp, active: running });
    progress.mockResolvedValue({ progress: finished });
    await mount();
    const panel = host.querySelector('.eval-suite-run')?.textContent ?? '';
    expect(panel).toContain('Finished');
    expect(panel).toContain('engineer');
    expect(panel).toContain('70.0%');
    expect(panel).toContain('would alert (hard)');
    expect(panel).toContain('$1.90');
  });

  it('a run found active on load keeps its result after the server no longer lists it as active', async () => {
    runState
      .mockResolvedValueOnce({ defaults, docker: dockerUp, active: running })
      .mockResolvedValue({ defaults, docker: dockerUp, active: null });
    progress.mockResolvedValue({ progress: finished });
    await mount();
    expect(runState.mock.calls.length).toBeGreaterThan(1); // refetched once the run settled
    expect(host.querySelector('.eval-suite-run')?.textContent).toContain('would alert (hard)');
    await click(bodyButton('Dismiss'));
    expect(host.querySelector('.eval-suite-run')).toBeNull();
  });

  it('a run the server no longer tracks says so, without guessing why (G1b review)', async () => {
    runState.mockResolvedValue({ defaults, docker: dockerUp, active: running });
    progress.mockResolvedValue({ progress: null });
    await mount();
    const panel = host.querySelector('.eval-suite-run')?.textContent ?? '';
    expect(panel).toContain('no longer tracked');
    expect(panel).not.toContain('restart');
  });

  it('a cancelled run reads as cancelled', async () => {
    runState.mockResolvedValue({ defaults, docker: dockerUp, active: running });
    progress.mockResolvedValue({
      progress: {
        ...finished,
        state: 'cancelled',
        cancelRequested: true,
        result: { ...finished.result, invalid: true },
      },
    });
    await mount();
    expect(host.querySelector('.eval-suite-run')?.textContent).toContain('Cancelled');
  });

  it('a started run is watched: Start run → the progress panel', async () => {
    await mount();
    await click(runButton());
    await click(bodyButton('Start run'));
    expect(progress).toHaveBeenCalledWith({ runId: 'a1' });
    expect(host.querySelector('.eval-suite-run')?.textContent).toContain('4/10 attempts');
  });
});
