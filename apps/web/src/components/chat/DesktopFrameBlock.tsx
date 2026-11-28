import type { DesktopFrameBlock as DesktopFrameBlockData } from '../../lib/chat-reducer';
import { desktopFrameUrl } from '../../lib/desktop-frame';

// The agent's desktop after one `desktop_*` tool call (plan 08 Task 6.5). The
// bytes are the recorder's frame, served by `GET /desktop/frames/…` with the
// same cookie as `/rpc/*`, so this is a plain `<img>`.

export function DesktopFrameBlock({ block }: { block: DesktopFrameBlockData }) {
  const alt = `Desktop after step ${block.step} of run ${block.runSeq}`;
  return (
    <figure className="desktop-frame-block">
      <img
        src={desktopFrameUrl(block)}
        alt={alt}
        className="desktop-frame-block-img"
        loading="lazy"
      />
      <figcaption className="desktop-frame-block-caption">
        {block.runSeq}.{block.step}
      </figcaption>
    </figure>
  );
}
