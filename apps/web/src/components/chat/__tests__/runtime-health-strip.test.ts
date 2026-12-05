// @vitest-environment jsdom
//
// plan actionable-failures §4.9 / D8 — the runtime-health strip above the composer. It SHOWS and
// COPIES: no Fix button (a fix goes through `apply_remedy` and its approval modal). Hidden when
// every check is ok. Plan names this file `.test.tsx`; the root vitest include only matches
// `apps/*/src/**/*.test.ts`, so it is a `.ts` file using `createElement`, like its siblings.

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const healthFn = vi.fn();
vi.mock('../../../rpc', () => ({
  rpc: { execution: { health: (...a: unknown[]) => healthFn(...a) } },
}));

const { RuntimeHealthStrip } = await import('../RuntimeHealthStrip');

const IMAGE = `mirror.gcr.io/library/node@sha256:${'0'.repeat(64)}`;
const missing = {
  checks: [
    {
      id: 'image-pulled',
      status: 'error',
      message: `The image is not in the local Docker cache: ${IMAGE}`,
      remedy: {
        id: 'DOCKER_IMAGE_NOT_PULLED',
        summary: 'Pull the pinned image on the host.',
        command: `docker pull ${IMAGE}`,
        where: 'host',
        safeToAutoApply: true,
      },
    },
  ],
};

let container: HTMLDivElement;
let root: Root;
let qc: QueryClient;

function mount(personalityId: string) {
  act(() => {
    root.render(
      createElement(
        QueryClientProvider,
        { client: qc },
        createElement(RuntimeHealthStrip, { personalityId }),
      ),
    );
  });
}
// Flush the query: a few macrotasks, then re-check, so a loaded machine does not race the render.
const settle = async () => {
  for (let i = 0; i < 5; i++)
    await act(async () => void (await new Promise((r) => setTimeout(r, 10))));
};

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  healthFn.mockReset();
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

describe('RuntimeHealthStrip', () => {
  it('renders nothing when there are no failing checks', async () => {
    healthFn.mockResolvedValue({ checks: [] });
    mount('swing-trader');
    await settle();
    expect(healthFn).toHaveBeenCalledWith({ personalityId: 'swing-trader' });
    expect(container.innerHTML).toBe('');
  });

  it('renders nothing while loading and when the call fails: a broken probe is not a failure', async () => {
    healthFn.mockRejectedValue(new Error('500'));
    mount('swing-trader');
    await settle();
    expect(container.innerHTML).toBe('');
  });

  it('a missing image is a row with a glyph, the text and a Copy button holding the exact command', async () => {
    healthFn.mockResolvedValue(missing);
    mount('swing-trader');
    await settle();
    const row = container.querySelector('[data-testid="runtime-health-row"]');
    expect(row?.textContent).toContain('✗');
    expect(row?.textContent).toContain('The image is not in the local Docker cache');
    expect(row?.textContent).toContain(`docker pull ${IMAGE}`);

    const writeText = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal('navigator', { clipboard: { writeText } });
    const copy = [...container.querySelectorAll('button')].find((b) => b.textContent === 'Copy');
    expect(copy).toBeDefined();
    await act(async () => copy?.click());
    expect(writeText).toHaveBeenCalledWith(`docker pull ${IMAGE}`);
  });

  it('has only a Copy button and no Fix: applying stays on the agent path (D8)', async () => {
    healthFn.mockResolvedValue(missing);
    mount('swing-trader');
    await settle();
    const labels = [...container.querySelectorAll('button')].map((b) => b.textContent);
    expect(labels).toEqual(['Copy']);
  });

  it('uses a glyph for warn, never colour alone', async () => {
    healthFn.mockResolvedValue({
      checks: [{ id: 'x', status: 'warn', message: 'Heads up', remedy: missing.checks[0]?.remedy }],
    });
    mount('swing-trader');
    await settle();
    expect(container.textContent).toContain('⚠');
  });

  it('a personalityId change refetches for the new personality', async () => {
    healthFn.mockResolvedValue({ checks: [] });
    mount('swing-trader');
    await settle();
    healthFn.mockResolvedValue(missing);
    mount('researcher');
    await settle();
    expect(healthFn).toHaveBeenCalledTimes(2);
    expect(healthFn).toHaveBeenLastCalledWith({ personalityId: 'researcher' });
    expect(container.textContent).toContain('docker pull');
  });

  it('a refusal with no remedy is a message-only row: no command, no Copy', async () => {
    healthFn.mockResolvedValue({
      checks: [
        {
          id: 'execution',
          status: 'error',
          message: 'Command execution is refused: docker is disabled.',
        },
      ],
    });
    mount('p');
    await settle();
    expect(container.textContent).toContain('Command execution is refused');
    expect(container.querySelector('code')).toBeNull();
    expect(container.querySelectorAll('button')).toHaveLength(0);
  });

  it('names the severity in text for a screen reader and labels Copy with its command', async () => {
    healthFn.mockResolvedValue(missing);
    mount('p');
    await settle();
    expect(container.querySelector('.runtime-health-sr')?.textContent).toBe('Error: ');
    const copy = container.querySelector('button');
    expect(copy?.getAttribute('aria-label')).toBe(`Copy command: docker pull ${IMAGE}`);
  });

  it('says so when the clipboard is unavailable or rejects, leaving the command to select', async () => {
    healthFn.mockResolvedValue(missing);
    mount('p');
    await settle();
    vi.stubGlobal('navigator', {});
    const copy = () => container.querySelector('button');
    await act(async () => copy()?.click());
    expect(copy()?.textContent).toBe('Copy failed — select the command');
    vi.stubGlobal('navigator', {
      clipboard: { writeText: vi.fn().mockRejectedValue(new Error('no')) },
    });
    await act(async () => copy()?.click());
    await settle();
    expect(copy()?.textContent).toBe('Copy failed — select the command');
    expect(container.textContent).toContain(`docker pull ${IMAGE}`);
  });

  it('shows the summary instead when a remedy carries no command', async () => {
    healthFn.mockResolvedValue({
      checks: [
        {
          id: 'x',
          status: 'error',
          message: 'Broken',
          remedy: { id: 'X', summary: 'Edit the config.', where: 'config', safeToAutoApply: false },
        },
      ],
    });
    mount('p');
    await settle();
    expect(container.textContent).toContain('Edit the config.');
    expect([...container.querySelectorAll('button')]).toHaveLength(0);
  });
});
