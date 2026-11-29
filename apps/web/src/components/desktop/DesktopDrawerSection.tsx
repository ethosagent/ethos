import { useSearchParams } from 'react-router-dom';
import { DesktopThumbnail } from './DesktopThumbnail';
import { DESKTOP_PARAM } from './desktop-view';
import { useDesktopStatus } from './useDesktopSession';

// The drawer's Desktop section: present only when the session has a desktop
// (`desktop.status` answered) and the stage is closed. "Open desktop" sets
// `?desktop=1`, which Chat reads to swap the stage in.

export function DesktopDrawerSection({ sessionId }: { sessionId: string | null }) {
  const [params, setParams] = useSearchParams();
  const open = params.get(DESKTOP_PARAM) === '1';
  const status = useDesktopStatus(sessionId ?? undefined, open ? false : 3000);
  if (open || !sessionId || !status.data) return null;
  return (
    <section className="right-drawer-section">
      <h3 className="right-drawer-section-title">Desktop</h3>
      <DesktopThumbnail
        sessionId={sessionId}
        status={status.data}
        onOpen={() => {
          const next = new URLSearchParams(params);
          next.set(DESKTOP_PARAM, '1');
          setParams(next);
        }}
      />
    </section>
  );
}
