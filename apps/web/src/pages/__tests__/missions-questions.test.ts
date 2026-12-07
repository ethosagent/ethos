import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { QuestionsPanel } from '../../components/missions/QuestionsPanel';

// Task 2.6a UI parity: a question a card can answer is answerable on the mission page too.
// Static markup, like `missions-parity.test.ts`.

const Q = {
  id: 'q1',
  text: 'May I run terminal?',
  options: ['Allow once', 'Do not allow'],
  recommended: 0,
  parkedItem: 'Add a streak counter',
  at: '2026-12-07T00:00:00.000Z',
};

const render = (questions: Array<typeof Q>, pending = false) =>
  renderToStaticMarkup(
    createElement(QuestionsPanel, { questions, pending, error: null, onAnswer: vi.fn() }),
  );

describe('QuestionsPanel', () => {
  it('renders nothing when no question is open', () => {
    expect(render([])).toBe('');
  });

  it('shows the question, one button per option, a skip, and says the rest continues', () => {
    const html = render([Q]);
    expect(html).toContain('May I run terminal?');
    expect(html).toContain('Add a streak counter');
    expect(html).toContain('The rest keeps going');
    expect(html).toContain('data-question-option="0"');
    expect(html).toContain('data-question-option="1"');
    expect(html).toContain('data-question-option="skip"');
    expect(html).toContain('Allow once');
    expect(html).toContain('Suggested');
  });

  it('uses no internal words', () => {
    expect(render([Q])).not.toMatch(/YOLO|ledger|charter|grant|\bL[0-4]\b/);
  });

  it('disables the buttons while an answer is in flight', () => {
    expect(render([Q], true)).toContain('disabled=""');
  });
});
