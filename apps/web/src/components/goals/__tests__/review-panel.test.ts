// @vitest-environment jsdom
//
// ReviewPanel: why a goal is parked in needs_review, what did not pass, and Accept / Retry / Reject.

import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ReviewPanel, type ReviewPanelProps } from '../ReviewPanel';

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

const review: ReviewPanelProps['review'] = {
  reason: 'Judges disagree on: readable',
  attemptN: 2,
  verdict: {
    score: 0.4,
    perCriterion: [
      { id: 'build', pass: true, evidence: 'exit 0', status: 'pass' },
      { id: 'readable', pass: false, evidence: 'j1: yes\nj0: no', status: 'contested' },
      { id: 'tests', pass: false, evidence: 'docker unavailable', status: 'unverifiable' },
    ],
  },
  evidence: [{ id: 'ev_1', kind: 'judge_rationale', producer: 'judge', bytes: 120 }],
  pendingRetry: false,
};

function render(over: Partial<ReviewPanelProps> = {}) {
  const props: ReviewPanelProps = {
    review,
    maxAttempts: 3,
    busy: false,
    onDecide: vi.fn(),
    ...over,
  };
  act(() => root.render(createElement(ReviewPanel, props)));
  return props;
}

const text = () => container.textContent ?? '';
const byId = (id: string) => container.querySelector<HTMLElement>(`[data-testid="${id}"]`);
const button = (label: string): HTMLButtonElement => {
  const b = [...container.querySelectorAll('button')].find((x) => x.textContent?.trim() === label);
  if (!b) throw new Error(`no button "${label}"`);
  return b;
};
const click = (el: HTMLElement) => act(() => el.click());
const typeNote = (value: string) => {
  const input = byId('review-note') as HTMLInputElement;
  const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
  act(() => {
    set?.call(input, value);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
};

describe('ReviewPanel', () => {
  it('says why the goal is parked, which attempt, and lists only what did not pass', () => {
    render();
    expect(text()).toContain('Judges disagree on: readable');
    expect(text()).toContain('attempt 2 of 3');
    const rows = [...container.querySelectorAll('[data-testid="review-criterion"]')];
    expect(rows.map((r) => r.textContent)).toEqual([
      expect.stringContaining('readable'),
      expect.stringContaining('tests'),
    ]);
    expect(text()).toContain('contested');
    expect(text()).toContain('unverifiable');
    expect(text()).not.toContain('exit 0');
  });

  it('lists the evidence the decision rests on', () => {
    render();
    expect(byId('review-evidence')?.textContent).toContain('judge_rationale');
    expect(byId('review-evidence')?.textContent).toContain('ev_1');
  });

  it('Accept sends the note', () => {
    const p = render();
    typeNote('checked by hand');
    click(button('Accept'));
    expect(p.onDecide).toHaveBeenCalledWith({ kind: 'accept', note: 'checked by hand' });
  });

  it('Retry sends the note that leads the next attempt', () => {
    const p = render();
    typeNote('cover the edge case');
    click(button('Retry'));
    expect(p.onDecide).toHaveBeenCalledWith({ kind: 'retry', note: 'cover the edge case' });
    expect(byId('review-no-attempts')).toBeNull();
  });

  it('with no attempt left, Retry says it ends the goal', () => {
    render({ maxAttempts: 2 });
    expect(byId('review-no-attempts')?.textContent).toContain('No attempts left');
  });

  it('Reject asks for confirmation before it fails the goal', () => {
    const p = render();
    click(button('Reject'));
    expect(p.onDecide).not.toHaveBeenCalled();
    click(button('Yes, reject goal'));
    expect(p.onDecide).toHaveBeenCalledWith({ kind: 'reject', note: '' });
  });

  it('keeping the goal cancels the confirmation', () => {
    const p = render();
    click(button('Reject'));
    click(button('Keep goal'));
    expect(p.onDecide).not.toHaveBeenCalled();
    expect(() => button('Yes, reject goal')).toThrow();
  });

  it('is inert while a decision is in flight', () => {
    render({ busy: true });
    expect(button('Accept').disabled).toBe(true);
    expect(button('Retry').disabled).toBe(true);
    expect(button('Reject').disabled).toBe(true);
  });

  it('survives a review with no verdict', () => {
    render({ review: { ...review, verdict: null, evidence: [] } });
    expect(text()).toContain('Judges disagree on: readable');
    expect(byId('review-evidence')).toBeNull();
  });

  it('shows "retry recorded" and offers no decision once a retry is queued', () => {
    render({ review: { ...review, pendingRetry: true } });
    expect(byId('review-retry-queued')?.textContent).toContain('Retry recorded');
    expect(container.querySelectorAll('button')).toHaveLength(0);
    expect(byId('review-note')).toBeNull();
  });
});
