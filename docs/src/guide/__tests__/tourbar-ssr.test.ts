import { createElement } from 'react';
import { describe, expect, it } from 'vitest';
import TourBar from '../../components/Guide/TourBar';
import { minutesLeft } from '../tour';
import { GRAPH } from './graph-fixture';
import { A, html, noop } from './ui-helpers';

// TR-2, TR-8, MB-1: the tour bar and its mobile stepper variant.

function render(step: number, variant: 'bar' | 'stepper' = 'bar'): string {
  return html(
    createElement(TourBar, {
      graph: GRAPH,
      step,
      variant,
      LinkComponent: A,
      onBack: noop,
      onNext: noop,
      onEnd: noop,
      onChapter: noop,
      onDetails: noop,
    }),
  );
}

describe('TourBar (bar)', () => {
  const out = render(2);

  it('shows the chapter, the counter and the minutes left (TR-2, TR-6)', () => {
    expect(out).toContain(`Chapter 2: The loop · 3 / 4 · ~${minutesLeft(GRAPH, 2)} min left`);
  });

  it('has Back, Next and End tour buttons', () => {
    for (const label of ['Back', 'Next', 'End tour']) {
      expect(out).toMatch(new RegExp(`<button[^>]*>${label}</button>`));
    }
  });

  it('has a chapter menu that jumps to each chapter (TR-8)', () => {
    expect(out).toContain('Chapters');
    expect(out).toContain('Start here');
    expect(out).toContain('The loop');
  });

  it('disables Back on the first step and Next on the last', () => {
    expect(render(0)).toMatch(/<button[^>]*disabled[^>]*>Back<\/button>/);
    expect(render(3)).toMatch(/<button[^>]*disabled[^>]*>Next<\/button>/);
    expect(out).not.toMatch(/<button[^>]*disabled[^>]*>(Back|Next)<\/button>/);
  });

  it('is not a stepper card', () => {
    expect(out).toContain('data-variant="bar"');
  });
});

describe('TourBar (stepper, MB-1)', () => {
  const out = render(1, 'stepper');
  it('is the swipeable card variant and carries the step title and text', () => {
    expect(out).toContain('data-variant="stepper"');
    expect(out).toContain('A personality');
    expect(out).toContain('six seven eight');
    expect(out).toContain('2 / 4');
  });
  it('still has Back and Next buttons', () => {
    expect(out).toContain('>Back<');
    expect(out).toContain('>Next<');
  });
});

describe('Show details (stepper, T9)', () => {
  it('is a real button on the stepper card so a phone tour reaches every panel field', () => {
    expect(render(1, 'stepper')).toMatch(/<button type="button"[^>]*>Show details<\/button>/);
  });
  it('is not on the desktop bar, where the panel is already open', () => {
    expect(render(1, 'bar')).not.toContain('Show details');
  });
  it('carries no hex colour', () => {
    expect(render(1, 'stepper')).not.toMatch(/#[0-9a-fA-F]{3,8}\b/);
  });
});
