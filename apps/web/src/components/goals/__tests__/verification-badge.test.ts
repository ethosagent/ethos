// @vitest-environment jsdom
//
// VerificationBadge labels a terminal goal's verification level; `unverified` is the
// warning-toned one, `legacy` and NULL are a muted dash.

import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { VerificationBadge } from '../VerificationBadge';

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

function badge(level: Parameters<typeof VerificationBadge>[0]['level']): HTMLElement {
  act(() => root.render(createElement(VerificationBadge, { level })));
  const el = container.querySelector<HTMLElement>('[data-testid="verification-badge"]');
  if (!el) throw new Error('badge not rendered');
  return el;
}

describe('VerificationBadge', () => {
  it('renders unverified in the warning tone', () => {
    const el = badge('unverified');
    expect(el.textContent).toBe('unverified');
    expect(el.style.color).toBe('var(--warning)');
  });

  it('renders legacy as a muted dash', () => {
    const el = badge('legacy');
    expect(el.textContent).toBe('—');
    expect(el.style.color).toBe('var(--text-tertiary)');
  });

  it('renders NULL and undefined as a muted dash', () => {
    expect(badge(null).textContent).toBe('—');
    expect(badge(undefined).style.color).toBe('var(--text-tertiary)');
  });

  it('renders a verified level in the success tone', () => {
    const el = badge('verified_host');
    expect(el.textContent).toBe('verified (host)');
    expect(el.style.color).toBe('var(--success)');
  });
});
