// @vitest-environment jsdom
//
// "Draft checks" (task GAPS-2, D13): the web twin of `ethos goals checks draft <id>`. It appears only for an
// interrupted / needs_clarification goal while the verifier is on, asks `goals.checks.draft`, and says why a
// refusal happened in a sentence.

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { App as AntApp } from 'antd';
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const draftCall = vi.fn();
const statusCall = vi.fn();
vi.mock('../../../rpc', () => ({
  rpc: {
    goals: {
      verifierStatus: () => statusCall(),
      checks: { draft: (a: unknown) => draftCall(a) },
    },
  },
}));

const { canDraftChecks, DraftChecksButton, draftRefusalText } = await import(
  '../DraftChecksButton'
);

// antd's popover measures with ResizeObserver, which jsdom lacks.
globalThis.ResizeObserver = class {
  observe() {}
  unobserve() {}
  disconnect() {}
};

let container: HTMLDivElement;
let root: Root;
beforeEach(() => {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  draftCall.mockReset();
  statusCall.mockReset();
  statusCall.mockResolvedValue({ mode: 'optional' });
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
  document.body.innerHTML = '';
});

const flush = () => act(async () => void (await new Promise((r) => setTimeout(r, 30))));
const buttonWith = (label: string) =>
  [...document.body.querySelectorAll('button')].find(
    (b) => b.textContent?.replace(/\s/g, '') === label,
  );

function render(status: string) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  act(() =>
    root.render(
      createElement(
        QueryClientProvider,
        { client },
        createElement(
          AntApp,
          null,
          createElement(DraftChecksButton, { goal: { id: 'g1', status } }),
        ),
      ),
    ),
  );
}

describe('canDraftChecks', () => {
  it('canDraftChecks is true only for interrupted / needs_clarification with the verifier on', () => {
    for (const status of ['interrupted', 'needs_clarification']) {
      expect(canDraftChecks({ status }, 'optional')).toBe(true);
      expect(canDraftChecks({ status }, 'required')).toBe(true);
      expect(canDraftChecks({ status }, 'off')).toBe(false);
      expect(canDraftChecks({ status }, null)).toBe(false);
    }
    for (const status of ['running', 'failed', 'cancelled', 'awaiting_approval', 'completed']) {
      expect(canDraftChecks({ status }, 'optional')).toBe(false);
    }
  });
});

describe('DraftChecksButton', () => {
  it('the button calls goals.checks.draft and reports a refusal reason as a sentence', async () => {
    draftCall.mockResolvedValue({ ok: false, reason: 'locked' });
    render('interrupted');
    await flush();
    const open = buttonWith('Draftchecks');
    expect(open).toBeDefined();
    act(() => open?.click());
    await flush();
    expect(document.body.textContent).toContain('already modified by earlier attempts');
    const confirm = [...document.body.querySelectorAll('.ant-popover button')].find(
      (b) => b.textContent?.includes('Draft') && !b.textContent.includes('checks'),
    );
    act(() => (confirm as HTMLButtonElement).click());
    await flush();
    expect(draftCall).toHaveBeenCalledWith({ id: 'g1' });
    expect(document.body.textContent).toContain(draftRefusalText('locked'));
  });

  it('no_checks_proposed is reported as a warning that the goal kept its status, and ok is not claimed as parked (U7)', async () => {
    draftCall.mockResolvedValue({ ok: false, reason: 'no_checks_proposed' });
    render('interrupted');
    await flush();
    act(() => buttonWith('Draftchecks')?.click());
    await flush();
    const confirm = [...document.body.querySelectorAll('.ant-popover button')].find(
      (b) => b.textContent?.includes('Draft') && !b.textContent.includes('checks'),
    );
    act(() => (confirm as HTMLButtonElement).click());
    await flush();
    expect(document.body.textContent).toContain('No checks were proposed');
    expect(document.body.textContent).toContain(draftRefusalText('no_checks_proposed'));
    expect(draftRefusalText('no_checks_proposed')).toMatch(/back to its previous status/);
    expect(document.body.textContent).not.toContain('will wait for your approval');
  });

  it('an RPC error is handled by the mutation, not left as an unhandled rejection', async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (e: unknown) => unhandled.push(e);
    process.on('unhandledRejection', onUnhandled);
    try {
      draftCall.mockRejectedValue(new Error('rpc down'));
      render('interrupted');
      await flush();
      act(() => buttonWith('Draftchecks')?.click());
      await flush();
      const confirm = [...document.body.querySelectorAll('.ant-popover button')].find(
        (b) => b.textContent?.includes('Draft') && !b.textContent.includes('checks'),
      );
      act(() => (confirm as HTMLButtonElement).click());
      await flush();
      await new Promise((r) => setTimeout(r, 20));
      expect(draftCall).toHaveBeenCalledWith({ id: 'g1' });
      expect(unhandled).toEqual([]);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });

  it('renders nothing for a goal that cannot be drafted', async () => {
    render('running');
    await flush();
    expect(buttonWith('Draftchecks')).toBeUndefined();
  });

  it('draftRefusalText has a sentence for every reason', () => {
    for (const r of [
      'not_found',
      'wrong_status',
      'locked',
      'verifier_off',
      'no_attempts_left',
      'unavailable',
      'no_checks_proposed',
    ] as const) {
      expect(draftRefusalText(r).length).toBeGreaterThan(20);
    }
  });
});
