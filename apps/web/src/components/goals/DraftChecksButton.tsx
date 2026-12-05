import { App as AntApp, Button, Popconfirm } from 'antd';
import { useDraftChecks, useVerifierStatus } from '../../features/goals/api/verifier';

type Mode = 'off' | 'optional' | 'required';
type Reason =
  | 'not_found'
  | 'wrong_status'
  | 'locked'
  | 'verifier_off'
  | 'no_attempts_left'
  | 'unavailable'
  | 'no_checks_proposed';

/** D13: only a goal that stopped (interrupted) or asked a question (needs_clarification), while the verifier is on. */
export function canDraftChecks(goal: { status: string }, mode: Mode | null): boolean {
  return (
    (goal.status === 'interrupted' || goal.status === 'needs_clarification') &&
    (mode === 'optional' || mode === 'required')
  );
}

const REASON_TEXT: Record<Reason, string> = {
  not_found: 'This goal no longer exists.',
  wrong_status: 'Only an interrupted or needs-clarification goal can have checks drafted.',
  locked: 'This goal already has locked checks; they are never redrafted.',
  verifier_off:
    'The verifier is off for this goal. Set goals.verifier.mode to optional or required.',
  no_attempts_left: 'No attempt is left to verify: the goal has used its attempts.',
  unavailable: 'Drafting checks is not available on this server right now.',
  no_checks_proposed:
    'The planning turn proposed no checks, so the goal went back to its previous status. Author the checks yourself, or try again.',
};

export function draftRefusalText(reason: Reason): string {
  return REASON_TEXT[reason];
}

/** The web twin of `ethos goals checks draft <id>`, next to Resume. Renders nothing when the goal cannot be drafted. */
export function DraftChecksButton({ goal }: { goal: { id: string; status: string } }) {
  const status = useVerifierStatus();
  const draft = useDraftChecks(goal.id);
  const { notification } = AntApp.useApp();
  if (!canDraftChecks(goal, status.data?.mode ?? null)) return null;
  return (
    <Popconfirm
      title="Draft checks for this goal?"
      description="Runs a planning turn that drafts checks for this goal, then waits for your approval. The workspace was already modified by earlier attempts."
      okText="Draft"
      cancelText="Cancel"
      onConfirm={async () => {
        // A rejected call already raised its notification (`useChecksMutation` onError); nothing more to say here.
        const out = await draft.mutateAsync().catch(() => null);
        if (!out) return;
        if (out.ok) {
          notification.success({
            message: 'Planning finished',
            description:
              'If the planning turn drafted checks, the goal is waiting for your approval; otherwise see its status.',
            placement: 'topRight',
          });
        } else if (out.reason) {
          notification.warning({
            message:
              out.reason === 'no_checks_proposed'
                ? 'No checks were proposed'
                : 'Checks not drafted',
            description: draftRefusalText(out.reason),
            placement: 'topRight',
          });
        }
      }}
    >
      <Button size="small" loading={draft.isPending}>
        Draft checks
      </Button>
    </Popconfirm>
  );
}
