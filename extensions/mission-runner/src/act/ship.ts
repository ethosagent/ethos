import type { safeFetch } from '@ethosagent/safety-network';
import type { MissionActor } from '@ethosagent/types';
import { CharterCanarySchema } from '../charter';
import type { MissionAudit } from '../tell/audit';

/**
 * The canary after a deploy (plan Task 3.2): probe a health URL for a window, roll back on the
 * first failed probe.
 *
 * Guarantees and their enforcers:
 * - "A bad deploy is rolled back inside the window": `watchCanary` calls `deps.rollback` as soon as
 *   one probe fails, at most `windowMs` after the first probe. Pinned by ship.test.ts, "forced bad
 *   deploy rolls back within the canary window".
 * - "A probe fails closed": a non-2xx answer, a refusal by `missionFetch`, a transport error and a
 *   probe that does not answer within `probeTimeoutMs` each fail it (`probeHealth`; ship.test.ts
 *   "runCanary"). Only a final status from 200 to 299 is healthy: a 3xx answer fails the probe.
 *   `probeTimeoutMs` is 5 seconds for a charter canary (`canaryConfigFromCharter`); the charter
 *   cannot change it.
 * - `watchCanary` returns when the window ends or a probe fails, so its caller (the `deploy` tool
 *   call) blocks for up to the whole window.
 * - "The probe goes through `missionFetch`": the caller passes the mission's bound fetch (wiring:
 *   `MissionNetwork.fetchFor(missionId).safeFetch`), never a raw fetch, so a URL outside
 *   `grant.network.allow` is refused and a loopback one is audited (ship.test.ts, "the health probe
 *   goes through missionFetch"). Nothing in this file imports `safeFetch` as a value.
 * - "No real sleeps in tests": time comes from `ShipTimer`, which the caller injects.
 * - "A rollback that fails is reported": `watchCanary` returns `rollback_failed` and appends an
 *   `fyi` with `rolledBack: false`; it never answers `healthy` for a window that failed.
 * The rollback itself is the caller's: it is a ledger action of its own (tools-missions
 * `deploy.ts`), not something this file performs. Events are existing `fyi` rows (`canary_failed`,
 * `canary_healthy`). Limitation: only the health URL is watched; a deploy that is healthy but wrong
 * is not caught, and a deploy that breaks after the window is not rolled back.
 */

export interface CanaryConfig {
  healthUrl: string;
  windowMs: number;
  intervalMs: number;
  probeTimeoutMs: number;
}

/** The charter's `canary` block as a config, or `null` when it has none or it does not parse. */
export function canaryConfigFromCharter(charter: unknown): CanaryConfig | null {
  const raw =
    charter !== null && typeof charter === 'object'
      ? (charter as Record<string, unknown>).canary
      : undefined;
  if (raw === undefined) return null;
  const parsed = CharterCanarySchema.safeParse(raw);
  if (!parsed.success) return null;
  return {
    healthUrl: parsed.data.health_url,
    windowMs: parsed.data.window_seconds * 1000,
    intervalMs: (parsed.data.interval_seconds ?? 10) * 1000,
    probeTimeoutMs: 5_000,
  };
}

/** The clock and timers of a canary. `after` returns its own cancel. */
export interface ShipTimer {
  now(): number;
  after(ms: number, fn: () => void): () => void;
}

/** The real timer (`Date.now`, `setTimeout`); tests pass a fake. */
export const systemTimer: ShipTimer = {
  now: () => Date.now(),
  after(ms, fn) {
    const t = setTimeout(fn, ms);
    return () => clearTimeout(t);
  },
};

export type CanaryVerdict =
  | { healthy: true; probes: number }
  | { healthy: false; probes: number; reason: string; atMs: number };

const sleep = (timer: ShipTimer, ms: number): Promise<void> =>
  new Promise((resolve) => {
    timer.after(ms, resolve);
  });

type ProbeResult = { ok: true } | { ok: false; reason: string };

async function probeHealth(
  fetchFn: typeof safeFetch,
  config: CanaryConfig,
  timer: ShipTimer,
): Promise<ProbeResult> {
  const abort = new AbortController();
  let cancel = (): void => undefined;
  const timeout = new Promise<'timeout'>((resolve) => {
    cancel = timer.after(config.probeTimeoutMs, () => {
      abort.abort();
      resolve('timeout');
    });
  });
  try {
    // `policy` is dropped by the bound fetch (`bindMissionFetch`); it is here for the type only.
    const res = await Promise.race([
      fetchFn(config.healthUrl, { policy: {}, init: { method: 'GET', signal: abort.signal } }),
      timeout,
    ]);
    if (res === 'timeout') return { ok: false, reason: 'timeout' };
    if (!res.ok) return { ok: false, reason: `refused: ${res.reason}` };
    const status = res.response.status;
    await res.response.body?.cancel().catch(() => undefined);
    return status >= 200 && status < 300 ? { ok: true } : { ok: false, reason: `status_${status}` };
  } catch (err) {
    return {
      ok: false,
      reason: `error: ${(err instanceof Error ? err.message : String(err)).slice(0, 120)}`,
    };
  } finally {
    cancel();
  }
}

/**
 * Probes at the start, every `intervalMs`, and at the end of the window. The first failure returns
 * unhealthy at once (`atMs` since the first probe); a window with every probe good is healthy.
 */
export async function runCanary(d: {
  config: CanaryConfig;
  fetch: typeof safeFetch;
  timer: ShipTimer;
}): Promise<CanaryVerdict> {
  const start = d.timer.now();
  const end = start + d.config.windowMs;
  let probes = 0;
  for (;;) {
    probes += 1;
    const r = await probeHealth(d.fetch, d.config, d.timer);
    if (!r.ok) return { healthy: false, probes, reason: r.reason, atMs: d.timer.now() - start };
    const left = end - d.timer.now();
    if (left <= 0) return { healthy: true, probes };
    await sleep(d.timer, Math.min(d.config.intervalMs, left));
  }
}

export type RollbackAnswer = { ok: boolean; actionId?: string; error?: string };

export interface ShipDeps {
  missionId: string;
  deployActionId: string;
  config: CanaryConfig;
  fetch: typeof safeFetch;
  timer: ShipTimer;
  /** Performs the rollback as its own ledger action (tools-missions `deploy.ts`). Never throws for a refusal. */
  rollback(reason: string): Promise<RollbackAnswer>;
  audit?: Pick<MissionAudit, 'append'>;
}

export type ShipOutcome =
  | { outcome: 'healthy'; probes: number }
  | { outcome: 'rolled_back'; reason: string; rollbackActionId?: string }
  | { outcome: 'rollback_failed'; reason: string; error: string };

/** Appends one `fyi`; an audit failure never stops a rollback, so it is reported as `false`. */
function note(d: ShipDeps, payload: Record<string, unknown>): boolean {
  if (d.audit === undefined) return false;
  try {
    d.audit.append({
      missionId: d.missionId,
      kind: 'fyi',
      actor: `mission:${d.missionId}` as MissionActor,
      payload: { ...payload, deployActionId: d.deployActionId },
    });
    return true;
  } catch {
    return false;
  }
}

/** Runs the canary and rolls the deploy back on a failed probe. */
export async function watchCanary(d: ShipDeps): Promise<ShipOutcome> {
  const verdict = await runCanary({ config: d.config, fetch: d.fetch, timer: d.timer });
  if (verdict.healthy) {
    note(d, {
      code: 'canary_healthy',
      title: `canary healthy for ${Math.round(d.config.windowMs / 1000)}s`,
      probes: verdict.probes,
    });
    return { outcome: 'healthy', probes: verdict.probes };
  }
  let answer: RollbackAnswer;
  try {
    answer = await d.rollback(verdict.reason);
  } catch {
    answer = { ok: false, error: 'rollback_threw' };
  }
  note(d, {
    code: 'canary_failed',
    title: answer.ok
      ? `canary failed (${verdict.reason}); rolled back`
      : `canary failed (${verdict.reason}); ROLLBACK FAILED`,
    reason: verdict.reason,
    probes: verdict.probes,
    atMs: verdict.atMs,
    rolledBack: answer.ok,
    ...(answer.actionId !== undefined ? { rollbackActionId: answer.actionId } : {}),
    ...(answer.ok ? {} : { error: answer.error ?? 'rollback_failed' }),
  });
  return answer.ok
    ? {
        outcome: 'rolled_back',
        reason: verdict.reason,
        ...(answer.actionId !== undefined ? { rollbackActionId: answer.actionId } : {}),
      }
    : {
        outcome: 'rollback_failed',
        reason: verdict.reason,
        error: answer.error ?? 'rollback_failed',
      };
}
