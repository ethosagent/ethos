/** What Stop means, said before it happens. Pinned by `pages/__tests__/missions-page.test.ts`. */
export const STOP_CONFIRM_TEXT =
  'Stopping is permanent. A stopped mission cannot be started again, and its id cannot be reused.';

/**
 * The confirm shown after Stop is pressed. `MissionDetail` calls the stop RPC only from `onConfirm`.
 */
export function StopConfirm(props: {
  pending: boolean;
  onConfirm: () => void;
  onCancel: () => void;
}) {
  return (
    <div role="alertdialog" className="mission-error" data-mission-stop-confirm>
      <div>{STOP_CONFIRM_TEXT}</div>
      <div className="mission-actions">
        <button
          type="button"
          data-mission-action="confirm-stop"
          disabled={props.pending}
          onClick={props.onConfirm}
        >
          Stop it for good
        </button>
        <button type="button" data-mission-action="cancel-stop" onClick={props.onCancel}>
          Keep it
        </button>
      </div>
    </div>
  );
}
