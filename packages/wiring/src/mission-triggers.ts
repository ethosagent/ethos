import { createHash } from 'node:crypto';
import type { MissionAction, MissionCharter, MissionWakeRequest } from '@ethosagent/types';
import type { WatcherManager } from '@ethosagent/watchers';
import type { MissionNetwork } from './compose-missions-network';

/**
 * Local triggers of a mission (plan missions Task 4.6, D17, D23): the `watch` trigger's watcher and
 * the bare repo's `ci_failed`. Pinned by `__tests__/trigger-local.test.ts`.
 */

/** The `git` trigger kinds the charter schema accepts (`Trigger` in mission-runner/src/charter.ts). */
const GIT_EVENT_KINDS: readonly string[] = ['ci_failed'];
const GIT_SHA = /^[0-9a-f]{40}$/;

export type GitEventRefusal = 'bad_event_kind' | 'bad_sha';

/**
 * The wake request a post-receive hook's `ethos missions event <id> <kind> <sha>` makes:
 * `{ source: 'event', event_ref: 'git:<kind>:<sha>' }`. The sha is validated as 40 lowercase hex
 * (so a hook cannot smuggle text into the reason or the ref), the kind against the schema's list.
 * Whether THIS mission lists the kind is `WakeQueue.enqueue`'s check (`event_not_in_charter`).
 */
export function gitEventRequest(
  missionId: string,
  kind: string,
  sha: string,
): { ok: true; req: MissionWakeRequest } | { ok: false; code: GitEventRefusal } {
  if (!GIT_EVENT_KINDS.includes(kind)) return { ok: false, code: 'bad_event_kind' };
  if (!GIT_SHA.test(sha)) return { ok: false, code: 'bad_sha' };
  return {
    ok: true,
    req: {
      missionId,
      source: 'event',
      reason: `git ${kind} ${sha}`,
      trigger: { kind: 'git', event: kind },
      eventRef: `git:${kind}:${sha}`,
    },
  };
}

export interface TriggerArmerDeps {
  /** The mission's charter; null when it has no readable one. */
  charter(missionId: string): Promise<Pick<MissionCharter, 'triggers'> | null>;
  /** The mission's ledger rows. */
  actions(missionId: string): MissionAction[];
  /** `createMissionNetwork(...)`: the binding task 3.0 left for this task. */
  network: Pick<MissionNetwork, 'fetchFor'>;
  /** A watcher manager whose polls use `fetchFn` and whose changes enqueue on the mission's queue. */
  /**
   * The mission's OWN watchers directory. A mission watcher lives apart from the host's default
   * `watchers.json`, so a manager without `missionWake` (and so without the mission's `fetch`)
   * never reads it. Required: an empty path makes `createTriggerArmer`'s arm throw
   * (`trigger-local.test.ts`, "refuses to arm when the host gives no watchersDir").
   */
  watchersDir(missionId: string): string;
  watchers: {
    managerFor(missionId: string, fetchFn: typeof fetch, watchersDir: string): WatcherManager;
  };
}

export interface ArmResult {
  /** Watcher ids created by this call. */
  armed: string[];
  /** Urls of `after: first_deploy` triggers still waiting for a done deploy. */
  pending: string[];
}

const MIN_WATCH_SECONDS = 60;
const DEFAULT_WATCH_MINUTES = 5;

function watcherIdFor(missionId: string, url: string): string {
  const slug = missionId
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  const tag = createHash('sha256').update(`${missionId}\n${url}`).digest('hex').slice(0, 8);
  return `m-${slug.slice(0, 30)}-${tag}`;
}

/**
 * Arms the charter's `watch` triggers. One with `after: first_deploy` stays `pending` (no watcher,
 * not an error) until the mission has a `deploy` action in state `done`; then it is created with the
 * mission's bound `fetch`, so the poll is gated by the charter's network allowlist. Idempotent: an
 * existing watcher is left alone. Enforcer of "does not exist before the first deploy is done":
 * the `deployDone` test below (`trigger-local.test.ts`, "creates no watcher until ...").
 * Limitation: nothing calls it from the tick or from an action settling yet; a host calls it.
 */
export function createTriggerArmer(d: TriggerArmerDeps): (missionId: string) => Promise<ArmResult> {
  return async (missionId) => {
    const out: ArmResult = { armed: [], pending: [] };
    const charter = await d.charter(missionId);
    if (!charter) return out;
    const deployDone = d
      .actions(missionId)
      .some((a) => a.actionClass === 'deploy' && a.state === 'done');
    for (const t of charter.triggers ?? []) {
      if (!('watch' in t)) continue;
      const { url, every_minutes, after } = t.watch;
      if (after === 'first_deploy' && !deployDone) {
        out.pending.push(url);
        continue;
      }
      const watchersDir = d.watchersDir(missionId);
      if (!watchersDir) throw new Error(`no watchersDir for mission "${missionId}"`);
      const manager = d.watchers.managerFor(
        missionId,
        d.network.fetchFor(missionId).fetch,
        watchersDir,
      );
      const id = watcherIdFor(missionId, url);
      if ((await manager.getWatcher(id)) !== null) continue;
      await manager.createWatcher({
        id,
        kind: 'http',
        target: url,
        intervalSeconds: Math.max(MIN_WATCH_SECONDS, (every_minutes ?? DEFAULT_WATCH_MINUTES) * 60),
        onChange: { mission: { missionId, trigger: { kind: 'watch', url } } },
      });
      out.armed.push(id);
    }
    return out;
  };
}
