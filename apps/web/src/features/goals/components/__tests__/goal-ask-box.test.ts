import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { askDisabledReason, GoalAskBox, type GoalAskBoxProps } from '../GoalAskBox';

// Static-markup render (no jsdom); `.test.ts` because the root vitest glob skips `.tsx`.

function render(props: Partial<GoalAskBoxProps> = {}): string {
  return renderToStaticMarkup(
    createElement(GoalAskBox, { status: 'running', onAsk: () => {}, ...props }),
  );
}

describe('GoalAskBox', () => {
  it('is enabled on a running goal with no reason shown', () => {
    const html = render();
    expect(html.match(/<input[^>]*>/)?.[0]).not.toContain('disabled');
    expect(html).not.toContain('ask-reason');
  });

  it.each(['completed', 'needs_clarification', 'cancelled'])(
    'is disabled with a visible reason when the goal is %s',
    (status) => {
      const html = render({ status });
      expect(html).toContain('disabled');
      expect(html).toContain(`This goal is ${status}, so it cannot take a question.`);
    },
  );

  it('shows "unanswered" while a question is pending and blocks another', () => {
    const html = render({ pending: true });
    expect(html).toContain('unanswered');
    expect(html).toContain('Waiting for the goal to answer the earlier question.');
    expect(html).toContain('disabled');
  });

  it('shows the question and the answer text once given', () => {
    const html = render({ question: 'where is it?', answer: 'it is in /work/out' });
    expect(html).toContain('where is it?');
    expect(html).toContain('it is in /work/out');
    expect(html).not.toContain('unanswered');
  });

  it('prefers the server canAsk over the status guess', () => {
    expect(render({ status: 'completed', canAsk: true })).not.toContain('ask-reason');
    const html = render({ canAsk: false });
    expect(html).toContain('This goal cannot take a question right now.');
    expect(html).toContain('disabled');
  });

  it('askDisabledReason is null only for live statuses without a pending question', () => {
    expect(askDisabledReason('judging')).toBeNull();
    expect(askDisabledReason('retrying', false)).toBeNull();
    expect(askDisabledReason('running', true)).not.toBeNull();
    expect(askDisabledReason('failed')).toContain('failed');
    expect(askDisabledReason('failed', false, true)).toBeNull();
    expect(askDisabledReason('running', true, false)).toContain('Waiting');
  });
});
