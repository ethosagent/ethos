import { useEffect, useState } from 'react';
import { DesktopReplay } from './DesktopReplay';
import { DesktopStage } from './DesktopStage';
import { desktopTakeoverFits, isNoDesktop } from './desktop-view';
import { useDesktopControl, useDesktopStatus } from './useDesktopSession';
import { useDesktopView } from './useDesktopView';

// The stage plus its lane and its calls. Chat renders THIS, not the stage: the
// socket must open when the mode opens and close when it collapses (the
// `TakeoverMode` reason), and `holding` has to reach the view so noVNC sends
// input only for the viewer that holds the lock.

export interface DesktopModeProps {
  sessionId: string;
  /** An approval's click target in desktop pixels, when one is pending. */
  approvalTarget?: unknown;
  /** Collapse the mode. Does NOT stop the desktop or hand back. */
  onBackToChat: () => void;
}

export function DesktopMode({ sessionId, approvalTarget, onBackToChat }: DesktopModeProps) {
  const [replayOpen, setReplayOpen] = useState(false);
  const [width, setWidth] = useState(() => (typeof window === 'undefined' ? 0 : window.innerWidth));
  useEffect(() => {
    const onResize = () => setWidth(window.innerWidth);
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, []);

  const statusQuery = useDesktopStatus(sessionId, 2000);
  const status = statusQuery.data ?? null;
  const view = useDesktopView({ sessionId, enabled: true });
  const control = useDesktopControl(sessionId, view.viewerId);
  const { setHolding } = view;
  useEffect(() => setHolding(control.holding), [control.holding, setHolding]);

  // The lock left this viewer (hand-back from elsewhere, agent timeout): the
  // status says someone else — or nobody — holds it now.
  const lockHolder = status?.lock.holder;
  const { holding, released } = control;
  useEffect(() => {
    if (holding && lockHolder !== undefined && lockHolder !== 'human') released();
  }, [holding, lockHolder, released]);

  const statusNotice =
    statusQuery.error && !isNoDesktop(statusQuery.error)
      ? statusQuery.error instanceof Error
        ? statusQuery.error.message
        : 'The desktop status could not be read.'
      : statusQuery.error
        ? 'This conversation has no desktop.'
        : null;

  return (
    <div className="desktop-mode">
      <DesktopStage
        hostRef={view.hostRef}
        viewStatus={view.status}
        notice={view.notice ?? statusNotice}
        status={status}
        holding={control.holding}
        pending={control.pending}
        controlNotice={control.notice}
        canTakeOver={desktopTakeoverFits(width)}
        approvalTarget={approvalTarget}
        replayOpen={replayOpen}
        onTakeOver={control.takeOver}
        onHandBack={control.handBack}
        onStop={control.stop}
        onToggleReplay={() => setReplayOpen((open) => !open)}
        onBackToChat={onBackToChat}
      />
      {replayOpen ? <DesktopReplay sessionId={sessionId} /> : null}
    </div>
  );
}
