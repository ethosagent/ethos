// @vitest-environment jsdom
//
// U7 / I1: the "No checks were proposed" note reads the goal's own events (the page polls `goals.get` every 3 s), because
// `goals.checks.draft` answers on the claim and no longer carries the outcome.

import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { describe, expect, it } from 'vitest';
import { NoChecksProposedNote, noChecksProposed } from '../NoChecksProposedNote';

const ev = (seq: number, eventType: string, payload: Record<string, unknown> = {}) => ({
  seq,
  eventType,
  payload,
});
const none = (seq: number) => ev(seq, 'checks_drafted', { skipped: 'none_proposed' });

describe('noChecksProposed', () => {
  it('is true for a goal back in a draftable status whose latest drafting turn proposed nothing', () => {
    for (const status of ['interrupted', 'needs_clarification']) {
      expect(
        noChecksProposed({ status }, [ev(1, 'plan_start'), ev(2, 'plan_ready'), none(3)]),
      ).toBe(true);
    }
  });

  it('is false while the turn runs, once parked, and with no event', () => {
    const events = [ev(1, 'plan_start'), none(2)];
    expect(noChecksProposed({ status: 'running' }, events)).toBe(false);
    expect(noChecksProposed({ status: 'awaiting_approval' }, events)).toBe(false);
    expect(noChecksProposed({ status: 'interrupted' }, [ev(1, 'plan_start')])).toBe(false);
  });

  it('ignores an event older than the last plan_start, and other checks_drafted payloads', () => {
    expect(
      noChecksProposed({ status: 'interrupted' }, [
        none(1),
        ev(2, 'plan_start'),
        ev(3, 'plan_ready'),
      ]),
    ).toBe(false);
    expect(
      noChecksProposed({ status: 'interrupted' }, [
        ev(1, 'plan_start'),
        ev(2, 'checks_drafted', { skipped: 'small' }),
        ev(3, 'checks_drafted', { awaiting: true }),
      ]),
    ).toBe(false);
  });

  it('does not depend on the order the events arrive in', () => {
    expect(noChecksProposed({ status: 'interrupted' }, [none(3), ev(1, 'plan_start')])).toBe(true);
  });
});

describe('NoChecksProposedNote', () => {
  it('renders the sentence only when no checks were proposed', () => {
    const el = document.createElement('div');
    const root = createRoot(el);
    act(() =>
      root.render(
        createElement(NoChecksProposedNote, {
          goal: { status: 'interrupted' },
          events: [ev(1, 'plan_start'), none(2)],
        }),
      ),
    );
    expect(el.textContent).toContain('No checks were proposed');
    act(() =>
      root.render(
        createElement(NoChecksProposedNote, { goal: { status: 'running' }, events: [none(2)] }),
      ),
    );
    expect(el.textContent).toBe('');
    act(() => root.unmount());
  });
});
