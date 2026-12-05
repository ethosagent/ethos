// @vitest-environment jsdom
//
// Lab → Eval → Suites → Tasks: the table shows "N train · M held-out", filters narrow it, a train
// row opens a drawer with the prompt, and a held-out row opens the hidden-task notice with no
// prompt. The server redacts (packages/wiring/src/eval-tasks.ts); a held-out row in these fixtures
// has no prompt to show, as the contract allows none.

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

const tasks = vi.fn();
const task = vi.fn();

vi.mock('../../rpc', () => ({
  rpc: {
    eval: { list: vi.fn(), start: vi.fn(), get: vi.fn(), output: vi.fn() },
    evalSuite: {
      list: vi.fn().mockResolvedValue({
        suites: [
          {
            suiteId: 'engineer',
            source: 'builtin',
            personality: 'engineer',
            version: '1',
            tasks: { train: 2, heldout: 1 },
            personalityInstalled: true,
            loadError: null,
            taskCounts: { flaky: 0, saturated: 0, retired: 0 },
            latest: null,
          },
        ],
      }),
      trend: vi.fn().mockResolvedValue({
        suiteId: 'engineer',
        runs: [],
        latestAlert: null,
        taskCounts: { flaky: 0, saturated: 0, retired: 0 },
      }),
      compare: vi.fn(),
      getRun: vi.fn(),
      runState: vi.fn().mockResolvedValue({
        defaults: {
          suites: ['engineer'],
          split: 'all',
          attempts: 1,
          budgetUsd: 1,
          concurrency: 1,
          maxConcurrency: 1,
          sampleSeed: 's',
        },
        docker: { available: true, cause: null, action: null },
        active: null,
      }),
      start: vi.fn(),
      progress: vi.fn(),
      cancel: vi.fn(),
      tasks,
      task,
    },
  },
}));
vi.mock('../../features/renderers/echarts-block', () => ({
  default: () => createElement('div', { className: 'chart-stub' }),
}));

const { Eval } = await import('../Eval');

const identity = { suiteId: 'engineer', sourceKind: 'authored' as const };
const trainA = {
  ...identity,
  taskId: 'engineer/bugfix/alpha',
  split: 'train' as const,
  category: 'bugfix',
  difficulty: 'easy' as const,
  graderKind: 'command',
  outcomes: [
    { runId: 'r2', outcome: 'pass' as const },
    { runId: 'r1', outcome: 'fail' as const },
  ],
};
const trainB = {
  ...identity,
  taskId: 'engineer/refactor/beta',
  split: 'train' as const,
  category: 'refactor',
  difficulty: 'hard' as const,
  graderKind: 'answer',
  outcomes: [],
};
const held = {
  ...identity,
  taskId: 'engineer/bugfix/gamma',
  split: 'heldout' as const,
  category: 'bugfix',
  difficulty: 'medium' as const,
  outcomes: [{ runId: 'r2', outcome: 'infra_error' as const }],
};
const PROMPT = 'Fix lib/chunk.js so node --test passes.';
const detail = {
  ...trainA,
  prompt: PROMPT,
  turns: ['and add a test'],
  env: {
    image: 'ethosagent/eval-node24',
    digest: 'sha256:ffffffffffff',
    network: 'none' as const,
    memoryMb: 1024,
    cpu: 1,
    timeoutSec: 600,
  },
  budget: { maxCostUsd: 0.6, maxToolCalls: 60 },
  grader: { kind: 'command', timeoutSec: 120 },
  fixtureFiles: ['lib/chunk.js', 'package.json'],
  fixtureTruncated: false,
  hasSolution: true,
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

const rowIds = () =>
  [...host.querySelectorAll('.eval-tasks tbody tr.ant-table-row')].map(
    (r) => r.querySelector('td')?.textContent,
  );
const drawerText = () => document.querySelector('.ant-drawer')?.textContent ?? '';

async function openRow(id: string) {
  const row = [...host.querySelectorAll('.eval-tasks tbody tr.ant-table-row')].find(
    (r) => r.querySelector('td')?.textContent === id,
  );
  await act(async () => {
    row?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
  });
  await settle();
}

beforeEach(() => {
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  tasks.mockResolvedValue({
    suiteId: 'engineer',
    counts: { train: 2, heldout: 1 },
    tasks: [trainA, trainB, held],
  });
  task.mockResolvedValue(detail);
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  document.body.innerHTML = '';
  vi.clearAllMocks();
});

describe('Suites → Tasks', () => {
  it('shows the counts, every row, and outcome glyphs with their words', async () => {
    await mount();
    expect(tasks).toHaveBeenCalledWith({ suiteId: 'engineer' });
    expect(host.querySelector('.eval-tasks-header')?.textContent).toContain('2 train · 1 held-out');
    expect(rowIds()).toEqual([trainA.taskId, trainB.taskId, held.taskId]);
    const dots = [...host.querySelectorAll('.eval-task-dot')].map((d) =>
      d.getAttribute('aria-label'),
    );
    expect(dots).toEqual(['pass in r2', 'fail in r1', 'infra error in r2']);
  });

  it('the split control and the id search narrow the table', async () => {
    await mount();
    // Segmented radios have no value attribute: All, Train, Held-out in order.
    const radios = () => [...host.querySelectorAll<HTMLInputElement>('.ant-segmented input')];
    await act(async () => radios()[2]?.click());
    await settle();
    expect(rowIds()).toEqual([held.taskId]);
    await act(async () => radios()[0]?.click());
    await settle();
    expect(rowIds()).toHaveLength(3);

    const input = host.querySelector<HTMLInputElement>('input[aria-label="Search task ids"]');
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
    await act(async () => {
      setter?.call(input, 'REFACTOR');
      input?.dispatchEvent(new Event('input', { bubbles: true }));
    });
    expect(rowIds()).toEqual([trainB.taskId]);
    expect(host.querySelector('.eval-tasks-header')?.textContent).toContain('showing 1');
  });

  it('an empty suite says it has no tasks; a filter with no match says so', async () => {
    tasks.mockResolvedValue({ suiteId: 'engineer', counts: { train: 0, heldout: 0 }, tasks: [] });
    await mount();
    expect(host.querySelector('.eval-tasks .ant-table-placeholder')?.textContent).toBe(
      'This suite has no tasks yet.',
    );
    expect(host.querySelector('.eval-tasks-header')?.textContent).toContain('0 train · 0 held-out');
  });

  it('a filter that matches nothing is not called an empty suite', async () => {
    await mount();
    const input = host.querySelector<HTMLInputElement>('input[aria-label="Search task ids"]');
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
    await act(async () => {
      setter?.call(input, 'zzz-no-such-task');
      input?.dispatchEvent(new Event('input', { bubbles: true }));
    });
    expect(host.querySelector('.eval-tasks .ant-table-placeholder')?.textContent).toBe(
      'No task matches these filters.',
    );
  });

  it('a train row opens a drawer with the prompt, env and fixture names', async () => {
    await mount();
    await openRow(trainA.taskId);
    expect(task).toHaveBeenCalledWith({ taskId: trainA.taskId });
    const text = drawerText();
    expect(text).toContain(PROMPT);
    expect(text).toContain('and add a test');
    expect(text).toContain('sha256:ffffffffffff');
    expect(text).toContain('lib/chunk.js');
    expect(text).toContain('separate read-only container with no network');
  });

  it('a held-out row opens the hidden notice, its identity and outcomes, and asks for no detail', async () => {
    await mount();
    await openRow(held.taskId);
    const text = drawerText();
    expect(text).toContain(
      "Hidden task: its content is not shown, so it can't leak into learning.",
    );
    expect(text).toContain(held.taskId);
    expect(text).toContain('infra error · r2');
    expect(text).not.toContain(PROMPT);
    expect(task).not.toHaveBeenCalled();
  });
});
