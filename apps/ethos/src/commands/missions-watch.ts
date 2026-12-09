import { EthosError } from '@ethosagent/types';
import { MISSION_PHASE_ICONS, MISSION_ROLE_LABELS } from '@ethosagent/web-contracts';
import type { MissionLive, MissionLiveItem, MissionsRuntime } from '@ethosagent/wiring';
import type { MissionsOutput } from './missions';

// `ethos missions watch <id> [--once]` (plan B3): the CLI side of the mission page's live view. It polls
// `MissionsRuntime.liveOf` every 2 s; when the digest changes it reprints the now line and the item
// rows, and appends the feed rows it has not printed yet. `--once` prints one snapshot and returns.
// The words are the server's (`missionLiveOf`), so they match the web's Now line, Work rows and Feed;
// the icons are `MISSION_PHASE_ICONS`, the web's table. Reads only: no lock, no actor. Split from
// missions.ts for its size limit. Pinned by `__tests__/missions-watch.test.ts`.

export const WATCH_POLL_MS = 2_000;
/** Feed rows the first print shows; later polls print every row not printed yet. */
export const WATCH_FIRST_FEED = 20;

export interface WatchDeps {
  missions: Partial<Pick<MissionsRuntime, 'liveOf'>>;
  /** Where a running watch prints; the entry passes `console.log`. */
  print?: (line: string) => void;
  /** Ends a running watch (Ctrl-C in the entry). */
  signal?: AbortSignal;
  /** Test seam; default a timer that the signal cuts short. */
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  pollMs?: number;
}

/** One item row as the web's Work row reads: `n. [Role: ]title  icon Label · attempt N (reason)`. */
export function itemRowLine(i: MissionLiveItem): string {
  const role = MISSION_ROLE_LABELS[i.role];
  const title = role === '' ? i.title : `${role}: ${i.title}`;
  const attempt = i.attempt === undefined ? '' : ` · attempt ${i.attempt}`;
  const reason = i.reason === undefined ? '' : ` (${i.reason})`;
  const bug = i.ethosBug === true ? '  SUSPECTED ETHOS BUG: parked, not retried' : '';
  return `${i.n}. ${title}  ${MISSION_PHASE_ICONS[i.phase]} ${i.label}${attempt}${reason}${bug}`;
}

/** The item rows, each followed by its goal (the web's "Open goal" link target). */
export function itemRowLines(live: Pick<MissionLive, 'items'>): string[] {
  if (live.items.length === 0) return ['Work: none adopted yet.'];
  return [
    'Work:',
    ...live.items.flatMap((i) => [
      `  ${itemRowLine(i)}`,
      ...(i.goalId === null ? [] : [`     goal ${i.goalId} (web: /goals/${i.goalId})`]),
    ]),
  ];
}

const feedLine = (r: MissionLive['feed'][number]): string => `${r.at}  ${r.sentence}`;

/** The now line and the item rows. */
export function snapshotLines(live: Pick<MissionLive, 'now' | 'items'>): string[] {
  return [`Now: ${live.now.sentence}`, ...itemRowLines(live)];
}

const defaultSleep = (ms: number, signal?: AbortSignal): Promise<void> =>
  new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    signal?.addEventListener(
      'abort',
      () => {
        clearTimeout(timer);
        resolve();
      },
      { once: true },
    );
  });

const notFound = (id: string): EthosError =>
  new EthosError({
    code: 'NOT_FOUND',
    cause: `mission "${id}" does not exist (or missions are off)`,
    action: 'Check the id with "ethos missions list".',
  });

export async function runWatchVerb(
  missionId: string,
  rest: readonly string[],
  deps: WatchDeps,
): Promise<MissionsOutput> {
  const liveOf = deps.missions.liveOf;
  if (liveOf === undefined) {
    throw new EthosError({
      code: 'INVALID_INPUT',
      cause: 'this missions runtime has no live view',
      action: 'Update Ethos.',
    });
  }
  const first = await liveOf(missionId);
  if (first === null) throw notFound(missionId);
  if (rest.includes('--once')) {
    return {
      lines: [
        ...snapshotLines(first),
        'Feed:',
        ...first.feed.slice(-WATCH_FIRST_FEED).map(feedLine),
      ],
      data: { live: first },
    };
  }
  const print = deps.print ?? (() => undefined);
  const sleep = deps.sleep ?? defaultSleep;
  const seen = new Set(first.feed.map((r) => r.id));
  for (const line of snapshotLines(first)) print(line);
  print('Feed:');
  for (const r of first.feed.slice(-WATCH_FIRST_FEED)) print(feedLine(r));
  let digest = first.digest;
  const stopped = (): boolean => deps.signal?.aborted === true;
  while (!stopped()) {
    await sleep(deps.pollMs ?? WATCH_POLL_MS, deps.signal);
    if (stopped()) break;
    const live = await liveOf(missionId);
    if (live === null) {
      print('The mission is gone; watch ends.');
      break;
    }
    if (live.digest === digest) continue;
    digest = live.digest;
    print('');
    for (const line of snapshotLines(live)) print(line);
    for (const r of live.feed) {
      if (seen.has(r.id)) continue;
      seen.add(r.id);
      print(`+ ${feedLine(r)}`);
    }
  }
  return { lines: [], data: { missionId } };
}
