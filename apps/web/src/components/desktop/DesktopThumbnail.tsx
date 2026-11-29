import type { DesktopStatusWire } from '@ethosagent/web-contracts';
import { useState } from 'react';
import { lockLine } from './desktop-view';

// The drawer's one 320px thumbnail (plan 08 Task 6.5), shown while the stage is
// closed. It is the newest recorded frame of the session (`status.frame`,
// computed server-side from the recorded rows), refreshed as the status poll
// advances — not a second VNC viewer, so it takes no viewer slot (max 4 per
// session) and no input path.

/** The frame URL of the newest recorded frame, or null when none is recorded. */
export function thumbnailSrc(status: DesktopStatusWire): string | null {
  return status.frame;
}

export function DesktopThumbnail({
  status,
  onOpen,
}: {
  status: DesktopStatusWire;
  onOpen: () => void;
}) {
  const src = thumbnailSrc(status);
  // A pruned frame 404s: remember which URL failed so a newer frame is tried again.
  const [failed, setFailed] = useState<string | null>(null);
  const lock = lockLine(status.lock, false);
  return (
    <div className="desktop-thumb">
      {src && failed !== src ? (
        <img
          className="desktop-thumb-img"
          src={src}
          alt="Latest frame of the agent's desktop"
          onError={() => setFailed(src)}
        />
      ) : (
        <p className="right-drawer-empty">No recorded frame. Open the desktop for the live view.</p>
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
