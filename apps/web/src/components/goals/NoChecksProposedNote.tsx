import { Typography } from 'antd';

type Ev = { eventType: string; seq: number; payload: Record<string, unknown> };

/**
 * U7 / I1: `goals.checks.draft` answers on the claim, so "the planning turn proposed nothing" reaches the page through the
 * goal itself: it is back in its prior status and `restoreAfterDrafting` appended `checks_drafted { skipped: 'none_proposed' }`
 * after that turn's `plan_start`. An older such event (before a later `plan_start`) is stale: that attempt has been superseded.
 * Pinned by __tests__/no-checks-proposed-note.test.ts.
 */
export function noChecksProposed(goal: { status: string }, events: readonly Ev[]): boolean {
  if (goal.status !== 'interrupted' && goal.status !== 'needs_clarification') return false;
  const ordered = [...events].sort((a, b) => a.seq - b.seq);
  let lastPlan = -1;
  for (const e of ordered) if (e.eventType === 'plan_start') lastPlan = e.seq;
  return ordered.some(
    (e) =>
      e.eventType === 'checks_drafted' && e.payload.skipped === 'none_proposed' && e.seq > lastPlan,
  );
}

/** Shown next to "Draft checks" once a drafting turn ended without a proposal. */
export function NoChecksProposedNote({
  goal,
  events,
}: {
  goal: { status: string };
  events: readonly Ev[];
}) {
  if (!noChecksProposed(goal, events)) return null;
  return (
    <Typography.Text type="secondary" data-testid="no-checks-proposed">
      No checks were proposed: the planning turn saved no draft, so the goal kept its previous
      status. Author the checks yourself, or try again.
    </Typography.Text>
  );
}
