import type { DesktopStatusWire } from '@ethosagent/web-contracts';
import { lockLine, statusBarText } from './desktop-view';

// The one dense row above the canvas (plan 08 Task 6.5): Geist Mono 13px,
// tabular numbers. The lock is a glyph AND a word; `guarded` is the only part
// in `--warning`, and it too is a word.

export function DesktopStatusBar({
  status,
  holding,
}: {
  status: DesktopStatusWire | null;
  holding: boolean;
}) {
  if (!status) {
    return (
      <div className="desktop-statusbar" role="status">
        <span>connecting…</span>
      </div>
    );
  }
  const lock = lockLine(status.lock, holding);
  return (
    <div className="desktop-statusbar" role="status" data-lock={status.lock.holder}>
      <span className="desktop-statusbar-lock" aria-hidden="true">
        {lock.glyph}
      </span>
      <span>{statusBarText(status, holding)}</span>
      {status.guarded ? <span className="desktop-statusbar-guarded">guarded</span> : null}
    </div>
  );
}
