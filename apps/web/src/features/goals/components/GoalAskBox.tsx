import { GOAL_LIVE_STATUSES } from '@ethosagent/types';
import { Button, Input } from 'antd';
import { useState } from 'react';

export interface GoalAskBoxProps {
  /** The goal's status; the box is disabled unless it is running, judging or retrying. */
  status: string;
  /** Send the question (wire `useGoalAsk(id).mutate`). */
  onAsk: (question: string) => void;
  /** True while the ask request is in flight. */
  asking?: boolean;
  /** The goal's latest question is unanswered (server `ask.pending`); blocks a second ask. */
  pending?: boolean;
  /** The server's whole ask rule (`ask.canAsk`); absent until a question was asked. */
  canAsk?: boolean;
  /** The latest question's text, when the server has it. */
  question?: string | null;
  /** The answer text once the goal replied (server `ask.answer`). */
  answer?: string | null;
}

/** Why the box is disabled, or null when it can send. */
export function askDisabledReason(
  status: string,
  pending?: boolean,
  canAsk?: boolean,
): string | null {
  if (canAsk === true) return null;
  if (!GOAL_LIVE_STATUSES.some((s) => s === status)) {
    return `This goal is ${status}, so it cannot take a question.`;
  }
  if (pending) return 'Waiting for the goal to answer the earlier question.';
  if (canAsk === false) return 'This goal cannot take a question right now.';
  return null;
}

/**
 * Presentational ask box for a running goal. The answer is a model reply that
 * carries a marker, so a goal may ignore it: the box shows "unanswered" rather
 * than inventing one. Rendered by the goal detail page (Task 1.5.4).
 */
export function GoalAskBox({
  status,
  onAsk,
  asking,
  pending,
  canAsk,
  question,
  answer,
}: GoalAskBoxProps) {
  const [text, setText] = useState('');
  const trimmed = text.trim();
  const reason = askDisabledReason(status, pending, canAsk);
  const send = () => {
    if (!trimmed || reason || asking) return;
    onAsk(trimmed);
    setText('');
  };
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
      <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
        <Input
          size="small"
          value={text}
          disabled={reason !== null}
          placeholder="Ask this goal a question"
          aria-label="Ask this goal a question"
          onChange={(e) => setText(e.target.value)}
          onPressEnter={send}
        />
        <Button
          size="small"
          type="primary"
          loading={asking}
          disabled={reason !== null || !trimmed}
          onClick={send}
        >
          Ask
        </Button>
      </div>
      {reason ? (
        <span data-testid="ask-reason" style={{ fontSize: 11, color: 'var(--text-tertiary)' }}>
          {reason}
        </span>
      ) : null}
      {question ? (
        <span data-testid="ask-question" style={{ fontSize: 11, color: 'var(--text-tertiary)' }}>
          {question}
        </span>
      ) : null}
      {answer ? (
        <div data-testid="ask-answer" style={{ whiteSpace: 'pre-wrap' }}>
          {answer}
        </div>
      ) : pending ? (
        <span data-testid="ask-unanswered" style={{ fontSize: 11, color: 'var(--text-tertiary)' }}>
          unanswered
        </span>
      ) : null}
    </div>
  );
}
