// The "Desktop" control in the chat header (plan 08 Task 6.5). It opens the
// stage, which replaces the whole chat column, so there is no pressed state: the
// way back is the stage's own "Back to chat". Chat renders it only when the
// session has a desktop: `desktop.status` answered, or a `desktop_frame` tool
// result already arrived.

export function DesktopToggle({ onOpen }: { onOpen: () => void }) {
  return (
    <button
      type="button"
      className="desktop-toggle"
      onClick={onOpen}
      title="Watch the agent's desktop"
    >
      Desktop
    </button>
  );
}
