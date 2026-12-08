// @vitest-environment jsdom
//
// The global (Library) sidebar must always show a Settings link: it used to
// sit inside the collapsed `Advanced` disclosure, so nobody found it. And the
// column must scroll as one — `.scope-nav` was `overflow: hidden`, so rows
// below the fold on a short window were unreachable.

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NewSessionModalProvider } from '../../hooks/useNewSessionModal';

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

vi.mock('../../rpc', () => ({
  rpc: {
    teams: { list: () => Promise.resolve({ items: [] }), get: () => Promise.resolve(null) },
    kanban: { getBoard: () => Promise.resolve(null) },
    documents: { list: () => Promise.resolve({ entries: [] }) },
    sessions: { list: () => Promise.resolve({ items: [] }) },
    personalities: {
      list: () => Promise.resolve({ items: [], defaultId: 'researcher' }),
      skillsList: () => Promise.resolve({ skills: [] }),
    },
    skills: { list: () => Promise.resolve({ skills: [] }) },
    plugins: { list: () => Promise.resolve({ plugins: [], mcpServers: [] }) },
    config: { get: () => Promise.resolve({ adminEnabled: false, personality: 'researcher' }) },
  },
}));

const { ScopeNav } = await import('../ScopeNav');

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  document.body.innerHTML = '';
});

describe('Library ScopeNav', () => {
  it('shows a Settings link with Advanced collapsed', async () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    await act(async () => {
      root.render(
        createElement(
          QueryClientProvider,
          { client },
          createElement(
            MemoryRouter,
            { initialEntries: ['/personalities'] },
            createElement(NewSessionModalProvider, null, createElement(ScopeNav)),
          ),
        ),
      );
    });
    const toggle = container.querySelector('.scope-nav-advanced-toggle');
    expect(toggle?.getAttribute('aria-expanded')).toBe('false');
    expect(container.querySelector('a[href="/settings"]')).not.toBeNull();
  });
});

describe('scope-nav stylesheet', () => {
  const css = readFileSync(join(import.meta.dirname, '..', '..', 'styles.css'), 'utf8');
  const block = (selector: string): string => {
    const start = css.indexOf(`\n${selector} {`);
    expect(start, `missing rule: ${selector}`).toBeGreaterThan(-1);
    return css.slice(start, css.indexOf('}', start));
  };

  it('the column scrolls as one instead of clipping', () => {
    const nav = block('.scope-nav');
    expect(nav).not.toContain('overflow: hidden');
    expect(nav).toContain('overflow-y: auto');
  });

  it('the session list keeps its natural height inside the scrolling column', () => {
    const list = block('.sidebar-session-list');
    expect(list).toContain('flex: 1 0 auto');
  });
});
