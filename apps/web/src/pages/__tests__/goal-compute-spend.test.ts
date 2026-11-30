import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { GoalSpend } from '../../features/goals/components/GoalSpend';
import { sandboxSpendFromEvents } from '../../features/goals/lib/sandbox-spend';

// Sandbox closeout T3: the goal page shows "LLM $x · compute $y" from the sandbox `usage` goal
// events. Goal.costUsd stays LLM-only. Enforcer: sandboxSpendFromEvents (Zod safeParse, no casts).

const ev = (id: number, payload: Record<string, unknown>, eventType = 'usage') => ({
  id,
  goalId: 'g',
  seq: id,
  eventType,
  payload,
  createdAt: id,
});
const html = (llm: number | null | undefined, events: ReturnType<typeof ev>[]) =>
  renderToStaticMarkup(createElement(GoalSpend, { costUsd: llm, events }));

describe('goal compute spend', () => {
  it('renders "LLM $0.40 · compute $0.15" from the latest sandbox usage event', () => {
    const out = html(0.4, [
      ev(1, { source: 'sandbox', costUsd: 0.05, activeSeconds: 10 }),
      ev(2, { inputTokens: 1, outputTokens: 1, estimatedCostUsd: 0.4 }),
      ev(3, { source: 'sandbox', costUsd: 0.15, activeSeconds: 42 }),
    ]);
    expect(out).toContain('LLM $0.40');
    expect(out).toContain('compute $0.15');
  });

  it('shows only the LLM cost when there are no sandbox events', () => {
    const out = html(0.4, [ev(1, { inputTokens: 1, outputTokens: 1, estimatedCostUsd: 0.4 })]);
    expect(out).toContain('$0.40');
    expect(out).not.toContain('compute');
    expect(out).not.toContain('LLM');
  });

  it('a null cost renders $0.00', () => {
    expect(html(null, [])).toContain('$0.00');
  });

  it('ignores malformed payloads without throwing', () => {
    const events = [
      ev(1, { source: 'sandbox', costUsd: 'lots', activeSeconds: 1 }),
      ev(2, { source: 'sandbox' }),
      ev(3, { source: 'sandbox', costUsd: -1, activeSeconds: 1 }),
      ev(4, { source: 'sandbox', costUsd: 0.2, activeSeconds: 5 }, 'tool_start'),
    ];
    expect(sandboxSpendFromEvents(events)).toBeNull();
    expect(html(0.4, events)).not.toContain('compute');
  });
});
