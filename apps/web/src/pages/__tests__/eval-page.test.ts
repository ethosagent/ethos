// @vitest-environment jsdom
//
// plan 02 G1 (U26): Lab → Eval has two tabs, Suites (the default) and Ad hoc
// (today's JSONL runner). `?create=1` still opens the Ad hoc submit modal.
// The Suites tab lists suites, shows the selected suite's trend, latest alert
// and a Compare of two runs, and points to Settings when nothing has run yet.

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

const evalList = vi.fn();
const suiteList = vi.fn();
const trend = vi.fn();
const compare = vi.fn();

vi.mock('../../rpc', () => ({
  rpc: {
    eval: { list: evalList, start: vi.fn(), get: vi.fn(), output: vi.fn() },
    evalSuite: {
      list: suiteList,
      trend,
      compare,
      getRun: vi.fn(),
      // The Run suite control (T9b; eval-suite-run.test.ts): Docker up, no run in flight.
      runState: vi.fn(async () => ({
        defaults: {
          suites: ['engineer'],
          split: 'all',
          attempts: 1,
          budgetUsd: 3,
          concurrency: 4,
          maxConcurrency: 16,
          sampleSeed: 'ethos-eval-cli-v1',
        },
        docker: { available: true, cause: null, action: null },
        active: null,
      })),
      progress: vi.fn(),
      start: vi.fn(),
      cancel: vi.fn(),
    },
  },
}));
// The chart itself is echarts on a canvas; the option builder is tested on its own.
vi.mock('../../features/renderers/echarts-block', () => ({
  default: () => createElement('div', { className: 'chart-stub' }),
}));

const { Eval } = await import('../Eval');

const alert = {
  alertId: 'n1--engineer',
  runId: 'n1',
  baselineRunId: 'w1',
  severity: 'hard' as const,
  delta: -0.2,
  ci95: [-0.3, -0.1] as [number, number],
  changed: ['model'],
  createdAt: 1,
};

const suite = (suiteId: string, latest: boolean) => ({
  suiteId,
  source: 'builtin' as const,
  personality: suiteId,
  version: '1',
  tasks: { train: 8, heldout: 2 },
  personalityInstalled: true,
  loadError: null,
  taskCounts: { flaky: 1, saturated: 2, retired: 3 },
  latest: latest
    ? {
        runId: 'n1',
        trigger: 'nightly' as const,
        startedAt: 2,
        ageMs: 3 * 3_600_000,
        pass1: 0.8,
        ci95: [0.7, 0.9] as [number, number],
        tasks: 10,
        flakyTasks: 1,
        alert,
      }
    : null,
});

const trendRun = (runId: string, startedAt: number, pass1: number, changed: string[] = []) => ({
  runId,
  trigger: 'nightly' as const,
  startedAt,
  status: 'completed' as const,
  pass1,
  ci95: [pass1 - 0.1, pass1 + 0.1] as [number, number],
  tasks: 10,
  flakyTasks: 0,
  fingerprintKey: 'k',
  changed,
  alert: null,
});

let root: Root;
let host: HTMLElement;

async function settle() {
  for (let i = 0; i < 8; i++) {
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });
  }
}

async function mount(url = '/eval') {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  await act(async () => {
    root.render(
      createElement(
        QueryClientProvider,
        { client },
        createElement(
          AntApp,
          null,
          createElement(MemoryRouter, { initialEntries: [url] }, createElement(Eval)),
        ),
      ),
    );
  });
  await settle();
}

const activeTab = () =>
  document.querySelector('.ant-tabs-tab-active')?.textContent?.trim() ?? '(none)';

beforeEach(() => {
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  evalList.mockResolvedValue({ runs: [] });
  suiteList.mockResolvedValue({ suites: [suite('engineer', true), suite('coach', false)] });
  trend.mockResolvedValue({
    suiteId: 'engineer',
    runs: [trendRun('n1', 2, 0.7, ['model']), trendRun('w1', 1, 1)],
    latestAlert: alert,
    taskCounts: { flaky: 1, saturated: 2, retired: 3 },
  });
  compare.mockResolvedValue({
    runA: 'w1',
    runB: 'n1',
    suites: [
      {
        suiteId: 'engineer',
        paired: { tasks: 10, delta: -0.3, ci95: [-0.5, -0.1], before: 1, now: 0.7 },
        changed: ['model'],
      },
    ],
  });
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  document.body.innerHTML = '';
  vi.clearAllMocks();
});

describe('Lab → Eval tabs (U26)', () => {
  it('renders Suites and Ad hoc, with Suites the default', async () => {
    await mount();
    const labels = [...document.querySelectorAll('.ant-tabs-tab')].map((t) => t.textContent);
    expect(labels).toEqual(['Suites', 'Ad hoc']);
    expect(activeTab()).toBe('Suites');
    expect(host.textContent).toContain('engineer');
    expect(evalList).not.toHaveBeenCalled();
  });

  it('?create=1 opens the Ad hoc submit modal on the Ad hoc tab', async () => {
    await mount('/eval?create=1');
    expect(activeTab()).toBe('Ad hoc');
    expect(document.body.textContent).toContain('New eval run');
    expect(document.querySelector('textarea')).not.toBeNull();
  });
});

describe('Suites tab', () => {
  it('lists pass@1 with CI, the scheduled run age, the alert and the task counts', async () => {
    await mount();
    const row = [...host.querySelectorAll('tr')].find((tr) => tr.textContent?.includes('engineer'));
    const text = row?.textContent ?? '';
    expect(text).toContain('80.0%');
    expect(text).toContain('70.0–90.0%');
    expect(text).toContain('nightly · 3h ago');
    expect(text).toContain('hard −20.0 pts');
    expect(text).toMatch(/1.*2.*3/);
  });

  it('shows the selected suite trend, its latest alert and the compare of two runs', async () => {
    await mount();
    expect(trend).toHaveBeenCalledWith({ suiteId: 'engineer', last: 30 });
    expect(host.querySelector('.chart-stub')).not.toBeNull();
    const detail = host.querySelector('.eval-suite-detail')?.textContent ?? '';
    expect(detail).toContain('Latest alert');
    expect(detail).toContain('hard −20.0 pts');
    expect(compare).toHaveBeenCalledWith({ runA: 'w1', runB: 'n1' });
    expect(detail).toContain('100.0% → 70.0% on 10 shared tasks');
    expect(detail).toContain('Δ −30.0 pts [−50.0, −10.0]');
    expect(detail).toContain('changed: model');
  });

  it('selects a suite row from the keyboard: rows are focusable, Enter and Space pick (G1a minor 5)', async () => {
    await mount();
    const rowOf = (id: string) =>
      [...host.querySelectorAll<HTMLElement>('tr.ant-table-row')].find((tr) =>
        tr.textContent?.includes(id),
      );
    const selected = (id: string) =>
      rowOf(id)?.classList.contains('eval-suite-row-selected') === true;
    const coach = rowOf('coach');
    expect(coach?.tabIndex).toBe(0);
    // A plain <tr> takes no aria-selected (G1b review): the selection is the row class.
    expect(coach?.hasAttribute('aria-selected')).toBe(false);
    expect(selected('engineer')).toBe(true);
    await act(async () => {
      coach?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    });
    await settle();
    expect(trend).toHaveBeenCalledWith({ suiteId: 'coach', last: 30 });
    expect(selected('coach')).toBe(true);
    await act(async () => {
      rowOf('engineer')?.dispatchEvent(new KeyboardEvent('keydown', { key: ' ', bubbles: true }));
    });
    await settle();
    expect(selected('engineer')).toBe(true);
  });

  it('with no runs yet points to Settings → Automation → Eval suite', async () => {
    suiteList.mockResolvedValue({ suites: [suite('engineer', false)] });
    trend.mockResolvedValue({
      suiteId: 'engineer',
      runs: [],
      latestAlert: null,
      taskCounts: { flaky: 0, saturated: 0, retired: 0 },
    });
    await mount();
    expect(host.textContent).toContain('No scheduled eval runs yet');
    const link = [...host.querySelectorAll('a')].find(
      (a) => a.getAttribute('href') === '/settings/automation/eval-suite',
    );
    expect(link?.textContent).toBe('Settings → Automation → Eval suite');
    expect(compare).not.toHaveBeenCalled();
  });
});
