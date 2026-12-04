import { useGoalAsk } from '../api/mutations';
import { useGoalDetail } from '../api/queries';
import { GoalAskBox } from './GoalAskBox';

/** `GoalAskBox` wired to a goal: asks through `goals.ask`, shows the server's `ask` state. */
export function GoalAskPanel({ goalId }: { goalId: string }) {
  const detail = useGoalDetail(goalId);
  const ask = useGoalAsk(goalId);
  const state = detail.data?.ask ?? null;
  const result = ask.data;
  const notRunning = result?.ok === false && result.reason === 'goal-not-running';
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
      <GoalAskBox
        status={detail.data?.goal.status ?? ''}
        onAsk={(question) => ask.mutate(question)}
        asking={ask.isPending}
        pending={state?.pending}
        canAsk={state?.canAsk}
        question={state?.question}
        answer={state?.answer}
      />
      {notRunning ? (
        <span style={{ fontSize: 11, color: 'var(--text-tertiary)' }}>
          This goal is not running; use the activity and file views instead.
        </span>
      ) : null}
    </div>
  );
}
