import { useState } from 'react';
import type { DesktopFrameBlock as DesktopFrameBlockData } from '../../lib/chat-reducer';
import { desktopFrameUrl } from '../../lib/desktop-frame';

// The agent's desktop after one `desktop_*` tool call (plan 08 Task 6.5). The
// bytes are the recorder's frame, served by `GET /desktop/frames/…` with the
// same cookie as `/rpc/*`, so this is a plain `<img>`.

export function DesktopFrameBlock({ block }: { block: DesktopFrameBlockData }) {
  // A pruned frame 404s; keep the caption, drop the broken image.
  const [missing, setMissing] = useState(false);
  const alt = `Desktop after step ${block.step} of run ${block.runSeq}`;
  return (
    <figure className="desktop-frame-block">
      {missing ? null : (
        <img
          src={desktopFrameUrl(block)}
          alt={alt}
          className="desktop-frame-block-img"
          loading="lazy"
          onError={() => setMissing(true)}
        />
      )}
      <figcaption className="desktop-frame-block-caption">
        {block.runSeq}.{block.step}
        {missing ? ' · frame not kept' : ''}
      </figcaption>
    </figure>
  );
}
