// @vitest-environment jsdom
//
// The evidence page's data hooks: a purged blob keeps its HTTP status (the panel words 410 as "purged"), and
// the checks read does not retry a refusal (every completed goal page asks for it).

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { BlobState } from '../../../../components/goals/EvidenceBlobPanel';

const evidenceGet = vi.fn();
const checksGet = vi.fn();
vi.mock('../../../../rpc', () => ({
  rpc: {
    goals: {
      evidence: { get: (a: unknown) => evidenceGet(a), list: vi.fn() },
      checks: { get: (a: unknown) => checksGet(a) },
    },
  },
}));
vi.mock('antd', () => ({ App: { useApp: () => ({ notification: { error: vi.fn() } }) } }));

const { useEvidenceBlob } = await import('../evidence');
const { useGoalChecks } = await import('../verifier');

let container: HTMLDivElement;
let root: Root;
beforeEach(() => {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  evidenceGet.mockReset();
  checksGet.mockReset();
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

/** What the mounted probe's hook returned last. */
let latest: unknown;
function Probe({ use }: { use: () => unknown }) {
  latest = use();
  return null;
}

/** Mounts `use()` under a QueryClient with react-query's retry default (only the delay is zeroed). */
async function mount<T>(use: () => T): Promise<{ current: () => T }> {
  const client = new QueryClient({ defaultOptions: { queries: { retryDelay: 0 } } });
  await act(async () => {
    root.render(createElement(QueryClientProvider, { client }, createElement(Probe, { use })));
  });
  await act(async () => {
    await new Promise((r) => setTimeout(r, 20));
  });
  return { current: () => latest as T };
}

describe('useEvidenceBlob', () => {
  it('keeps the HTTP status of a purged blob so the panel can say "purged"', async () => {
    evidenceGet.mockRejectedValue(
      Object.assign(new Error('This evidence was purged.'), { status: 410 }),
    );
    const h = await mount(() => useEvidenceBlob('g1', 'e1'));
    expect(h.current()).toEqual({
      status: 'error',
      httpStatus: 410,
      message: 'This evidence was purged.',
    } satisfies BlobState);
    expect(evidenceGet).toHaveBeenCalledWith({ id: 'g1', evidenceId: 'e1' });
  });

  it('an error with no status has a null httpStatus; nothing open is null', async () => {
    evidenceGet.mockRejectedValue(new Error('boom'));
    const h = await mount(() => useEvidenceBlob('g1', 'e1'));
    expect(h.current()).toMatchObject({ status: 'error', httpStatus: null });
    const none = await mount(() => useEvidenceBlob('g1', null));
    expect(none.current()).toBeNull();
  });

  it('returns the blob once loaded', async () => {
    evidenceGet.mockResolvedValue({
      mime: 'text/plain',
      text: 'hi',
      redacted: false,
      truncated: false,
    });
    const h = await mount(() => useEvidenceBlob('g1', 'e1'));
    expect(h.current()).toEqual({
      status: 'ok',
      mime: 'text/plain',
      text: 'hi',
      redacted: false,
      truncated: false,
    });
  });
});

describe('useGoalChecks', () => {
  it('does not retry a refusal', async () => {
    checksGet.mockRejectedValue(new Error('not configured'));
    await mount(() => useGoalChecks('g1', true));
    expect(checksGet).toHaveBeenCalledTimes(1);
  });
});
