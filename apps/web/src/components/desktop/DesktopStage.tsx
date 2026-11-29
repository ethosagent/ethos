import type { DesktopStatusWire } from '@ethosagent/web-contracts';
import type { RefObject } from 'react';
import { TakeoverUnavailableNote } from '../browser/TakeoverStage';
import { DesktopStatusBar } from './DesktopStatusBar';
import type { ControlOp } from './desktop-actions';
import { type DesktopViewStatus, targetRingFraction } from './desktop-view';

// The desktop stage (plan 08 Task 6.5): replaces the chat column the way the
// browser takeover does, and is a MODE, not a layer. One dense status row, the
// noVNC canvas scaled to fit on `--bg-base`, and verbs-only buttons. No cards.
//
// "Take over" is replaced by the existing `TakeoverUnavailableNote` below the
// takeover breakpoint: the view is watch-only there.

export interface DesktopStageProps {
  /** Where noVNC draws. */
  hostRef: RefObject<HTMLDivElement | null>;
  viewStatus: DesktopViewStatus;
  /** Why the canvas is not showing, when it is not (lane close or status failure). */
  notice: string | null;
  status: DesktopStatusWire | null;
  /** This viewer holds the input lock. */
  holding: boolean;
  /** The `desktop.*` call in flight; disables the buttons. */
  pending: ControlOp | null;
  /** Failure sentence of the last call (409: "Another viewer has control"). */
  controlNotice: string | null;
  /** The viewport can offer take-over. */
  canTakeOver: boolean;
  /** An approval's click target in desktop pixels (`structured.target`), or null. */
  approvalTarget: unknown;
  replayOpen: boolean;
  onTakeOver: () => void;
  onHandBack: () => void;
  onStop: () => void;
  onToggleReplay: () => void;
  onBackToChat: () => void;
}

export function DesktopStage({
  hostRef,
  viewStatus,
  notice,
  status,
  holding,
  pending,
  controlNotice,
  canTakeOver,
  approvalTarget,
  replayOpen,
  onTakeOver,
  onHandBack,
  onStop,
  onToggleReplay,
  onBackToChat,
}: DesktopStageProps) {
  const screen = status?.screen ?? { width: 1280, height: 800 };
  const ring = targetRingFraction(approvalTarget, screen);
  const stopped = status?.state === 'stopped';
  const shownNotice = controlNotice ?? notice;
  return (
    <section className="desktop-stage" aria-label="Agent desktop">
      <div className="desktop-stage-bar">
        <DesktopStatusBar status={status} holding={holding} />
        <div className="desktop-stage-actions">
          {holding ? (
            <button
              type="button"
              className="desktop-stage-btn desktop-stage-btn-primary"
              onClick={onHandBack}
              disabled={pending !== null}
            >
              {pending === 'handback' ? 'Handing back…' : 'Hand back'}
            </button>
          ) : canTakeOver ? (
            <button
              type="button"
              className="desktop-stage-btn desktop-stage-btn-primary"
              onClick={onTakeOver}
              disabled={pending !== null || viewStatus !== 'live' || stopped}
            >
              {pending === 'takeover' ? 'Taking over…' : 'Take over'}
            </button>
          ) : null}
          <button
            type="button"
            className="desktop-stage-btn"
            onClick={onToggleReplay}
            aria-pressed={replayOpen}
          >
            Replay
          </button>
          <button
            type="button"
            className="desktop-stage-btn"
            onClick={onStop}
            disabled={pending !== null || stopped}
          >
            {pending === 'stop' ? 'Stopping…' : 'Stop desktop'}
          </button>
          <button type="button" className="desktop-stage-btn" onClick={onBackToChat}>
            Back to chat
          </button>
        </div>
      </div>
      {!canTakeOver ? <TakeoverUnavailableNote reason="narrow" /> : null}
      {shownNotice ? (
        <p className="desktop-stage-notice" role="status">
          <span aria-hidden="true">⚠</span> {shownNotice}
        </p>
      ) : null}
      <div className="desktop-stage-canvas" data-view={viewStatus} data-lock={status?.lock.holder}>
        {/* The frame holds the screen's own aspect ratio, so the ring's percent
            offsets land on the same pixel noVNC draws at any size. */}
        <div
          className="desktop-stage-frame"
          style={{
            aspectRatio: `${screen.width} / ${screen.height}`,
            width: `min(100%, calc((100dvh - 8rem) * ${screen.width / screen.height}))`,
          }}
        >
          <div ref={hostRef} className="desktop-stage-host" />
          {ring ? (
            <span
              className="desktop-stage-ring"
              aria-hidden="true"
              style={{ left: `${ring.left * 100}%`, top: `${ring.top * 100}%` }}
            />
          ) : null}
        </div>
        {viewStatus !== 'live' ? (
          <p className="desktop-stage-blank">
            {viewStatus === 'connecting' ? '· connecting to the desktop…' : 'no live view'}
          </p>
        ) : null}
      </div>
    </section>
  );
}
