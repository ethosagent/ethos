import { MISSION_PHASE_ICONS, type MissionsLiveOutput } from '@ethosagent/web-contracts';
import { toneIcon } from './live-tone';

// What the mission is doing right now, in one mono line under the status sentence (plan B3). The
// words are the server's (`nowLineOf`), so `ethos missions watch` prints the same line. No text
// animation: the line is replaced when a live frame arrives.
export function NowLine({ now }: { now: MissionsLiveOutput['now'] }) {
  const icon = now.phase === undefined ? toneIcon(now.tone) : MISSION_PHASE_ICONS[now.phase];
  return (
    <div
      className={`mission-now mission-tone-${now.tone}`}
      data-mission-now
      data-now-tone={now.tone}
      aria-live="polite"
    >
      <span className="mission-now-icon" aria-hidden="true">
        {icon}
      </span>
      <span className="mission-now-text">Now: {now.sentence}</span>
    </div>
  );
}
