import { useCallback, useMemo } from 'react';
import { useSearchParams } from 'react-router-dom';
import { transcriptHasDesktopFrame } from '../../lib/desktop-frame';
import { DESKTOP_PARAM } from './desktop-view';
import { useDesktopStatus } from './useDesktopSession';

// Plan 08 Task 6.5, the chat page's half of the desktop view, pulled out of `Chat.tsx`. The toggle
// exists only when this session has a desktop: `desktop.status` answered (a 404 is "none"), or a
// `desktop_frame` tool result already arrived in this transcript, or a desktop takeover is
// pending. The open state is `?desktop=1`, so the drawer's "Open desktop" and the header toggle
// are the same switch.
export function useChatDesktop(opts: {
  sessionId: string | null | undefined;
  turns: Parameters<typeof transcriptHasDesktopFrame>[0];
  takeoverPending: boolean;
}): { hasDesktop: boolean; desktopOpen: boolean; setDesktopOpen: (open: boolean) => void } {
  const [searchParams, setSearchParams] = useSearchParams();
  const status = useDesktopStatus(opts.sessionId ?? undefined, false);
  const sawFrame = useMemo(() => transcriptHasDesktopFrame(opts.turns), [opts.turns]);
  const hasDesktop = status.isSuccess || sawFrame || opts.takeoverPending;
  const desktopOpen = Boolean(
    hasDesktop && opts.sessionId && searchParams.get(DESKTOP_PARAM) === '1',
  );
  const setDesktopOpen = useCallback(
    (open: boolean) => {
      const next = new URLSearchParams(searchParams);
      if (open) next.set(DESKTOP_PARAM, '1');
      else next.delete(DESKTOP_PARAM);
      setSearchParams(next);
    },
    [searchParams, setSearchParams],
  );
  return { hasDesktop, desktopOpen, setDesktopOpen };
}
