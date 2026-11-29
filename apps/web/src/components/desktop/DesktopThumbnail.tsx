import type { DesktopStatusWire } from '@ethosagent/web-contracts';
import { desktopFrameUrl } from '../../lib/desktop-frame';
import { lockLine } from './desktop-view';

// The drawer's one 320px thumbnail (plan 08 Task 6.5), shown while the stage is
// closed. It is the recorded frame of the run's current step, refreshed as the
// status poll advances the step — not a second VNC viewer, so it takes no
// viewer slot (max 4 per session) and no input path.

/** The frame URL of the status's current step, or null between runs. */
export function thumbnailSrc(sessionId: string, status: DesktopStatusWire): string | null {
  if (!status.run) return null;
  return desktopFrameUrl({ sessionId, runSeq: status.run.runSeq, step: status.run.step });
}

export function DesktopThumbnail({
  sessionId,
  status,
  onOpen,
}: {
  sessionId: string;
  status: DesktopStatusWire;
  onOpen: () => void;
}) {
  const src = thumbnailSrc(sessionId, status);
  const lock = lockLine(status.lock, false);
  return (
    <div className="desktop-thumb">
      {src ? (
        <img className="desktop-thumb-img" src={src} alt="Latest frame of the agent's desktop" />
      ) : (
        <p className="right-drawer-empty">No frame yet. The desktop is {status.state}.</p>
      )}
      <div className="desktop-thumb-row">
        <span className="desktop-thumb-state">
          <span aria-hidden="true">{lock.glyph}</span> {lock.word}
        </span>
        <button type="button" className="desktop-stage-btn" onClick={onOpen}>
          Open desktop
        </button>
      </div>
    </div>
  );
}
