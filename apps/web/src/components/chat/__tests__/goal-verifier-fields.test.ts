// @vitest-environment jsdom
//
// The create form's verifier fields follow `goals.settings.verifierMode`: none when off, "Skip verification"
// plus the JSON checks field when optional, only the JSON field when required. Contradictory input is
// refused client-side (and again by the server's checkCreatorSpec); nothing is dropped silently.

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

let mode: 'off' | 'optional' | 'required' = 'off';
vi.mock('../../../rpc', () => ({
  rpc: {
    goals: {
      settings: () => Promise.resolve({ allowCheckCommands: false, verifierMode: mode }),
    },
  },
}));

const { GoalIntakeModal } = await import('../GoalIntakeModal');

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

const SPEC = {
  version: 1,
  checks: [
    {
      id: 'unit',
      kind: 'command',
      description: 'echo prints ok',
      run: 'echo ok',
      stdout: { op: 'contains', value: 'ok' },
    },
  ],
  rubric: [],
  threshold: 0.8,
};

async function render(m: typeof mode) {
  mode = m;
  const onConfiguredRun = vi.fn();
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  await act(async () => {
    root.render(
      createElement(
        QueryClientProvider,
        { client },
        createElement(GoalIntakeModal, {
          open: true,
          onClose: () => {},
          userMessage: 'make tests pass',
          restatedGoal: 'Make the tests pass',
          onQuickStart: () => {},
          onConfiguredRun,
        }),
      ),
    );
  });
  const configure = [...container.querySelectorAll('button')].find((b) =>
    b.textContent?.includes('Configure'),
  );
  await act(async () => configure?.click());
  return onConfiguredRun;
}

function setValue(el: HTMLInputElement | HTMLTextAreaElement, value: string) {
  const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement : HTMLInputElement;
  Object.getOwnPropertyDescriptor(proto.prototype, 'value')?.set?.call(el, value);
  el.dispatchEvent(
    new Event(el instanceof HTMLTextAreaElement ? 'input' : 'input', { bubbles: true }),
  );
}

const spec = () => container.querySelector<HTMLTextAreaElement>('#goal-verifier-spec');
const skip = () =>
  [...container.querySelectorAll('label')].find((l) =>
    l.textContent?.includes('Skip verification'),
  );
const run = async () => {
  const b = [...container.querySelectorAll('button')].find((x) => x.textContent === 'Run goal');
  await act(async () => b?.click());
};

describe('GoalIntakeModal verifier fields', () => {
  it('mode off shows neither field', async () => {
    await render('off');
    expect(spec()).toBeNull();
    expect(skip()).toBeUndefined();
  });

  it('mode optional shows Skip verification and the JSON field', async () => {
    await render('optional');
    expect(spec()).not.toBeNull();
    expect(skip()).toBeDefined();
  });

  it('mode required shows only the JSON field', async () => {
    await render('required');
    expect(spec()).not.toBeNull();
    expect(skip()).toBeUndefined();
  });

  it('Run with a valid spec sends verifierSpec and no criteria', async () => {
    const onRun = await render('optional');
    await act(async () => setValue(spec() as HTMLTextAreaElement, JSON.stringify(SPEC)));
    await run();
    const sent = onRun.mock.calls[0]?.[0];
    expect(sent.verifierSpec.checks[0].id).toBe('unit');
    expect(sent.verify).toBeUndefined();
  });

  it('Run with invalid JSON shows the error and does not submit', async () => {
    const onRun = await render('optional');
    await act(async () => setValue(spec() as HTMLTextAreaElement, '{nope'));
    await run();
    expect(onRun).not.toHaveBeenCalled();
    expect(container.querySelector('[data-testid="goal-verifier-error"]')?.textContent).toMatch(
      /Not valid JSON/,
    );
  });

  it('the error is announced to assistive tech (role alert, aria-live)', async () => {
    await render('optional');
    await act(async () => setValue(spec() as HTMLTextAreaElement, '{nope'));
    await run();
    const el = container.querySelector('[data-testid="goal-verifier-error"]');
    expect(el?.getAttribute('role')).toBe('alert');
    expect(el?.getAttribute('aria-live')).toBe('polite');
  });

  it('Run with criteria rows and a spec refuses with the either-or message', async () => {
    const onRun = await render('optional');
    const desc = container.querySelector<HTMLInputElement>('input[placeholder="Description"]');
    if (!desc) throw new Error('no description input');
    await act(async () => setValue(desc, 'tests pass'));
    await act(async () => setValue(spec() as HTMLTextAreaElement, JSON.stringify(SPEC)));
    await run();
    expect(onRun).not.toHaveBeenCalled();
    expect(container.querySelector('[data-testid="goal-verifier-error"]')?.textContent).toBe(
      'Use either the criteria above or verifier checks, not both.',
    );
  });

  it('Skip verification sends verify:false', async () => {
    const onRun = await render('optional');
    const box = skip()?.querySelector('input');
    await act(async () => box?.click());
    await run();
    expect(onRun.mock.calls[0]?.[0].verify).toBe(false);
  });
});
