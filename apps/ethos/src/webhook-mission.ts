import { createHash } from 'node:crypto';
import type { MissionWakePort } from '@ethosagent/types';
import type { WebhookConfig } from './webhook-server';

/**
 * The mission branch of `createWebhookServer` (plan missions Task 4.6, D17). It runs only after the
 * bearer check and `hmacValid` passed, so an unverified request never reaches it
 * (`__tests__/webhook-mission-route.test.ts`, "a bad signature never enqueues"). `buildWebhooks`
 * (`packages/config/src/builders/webhooks.ts`) refuses a mission hook that has no `hmac.secret`
 * (`config-webhooks-mission.test.ts`, "refuses a mission hook without hmac.secret"), so a mission
 * hook that reaches this branch always has a signature to check. It never starts a
 * turn: the only effect is `MissionWakePort.enqueue`, which refuses an unknown or inactive mission
 * and an event the charter does not list.
 *
 * | condition                                    | status | body `error`           | enqueued |
 * | -------------------------------------------- | ------ | ---------------------- | -------- |
 * | event name absent from header and body       | 400    | cannot determine event | no       |
 * | event not in the hook's `events` list        | 200    | `filtered: true`       | no       |
 * | no mission port wired                        | 503    | missions_unavailable   | no       |
 * | mission unknown                              | 404    | mission_not_found      | no       |
 * | mission not active                           | 409    | mission_not_active     | no       |
 * | event not in the charter's triggers          | 403    | event_not_in_charter   | no       |
 * | mission has too many events waiting          | 429    | too_many_pending       | no       |
 * | write lock busy, or the queue threw          | 503    | missions_busy          | no       |
 * | accepted (a replayed signed body too)        | 202    | `queued: true`         | once     |
 *
 * Limits: a mission hook body over 1 MiB is answered 413 before the signature check (`readBody`,
 * webhook-body.ts, pinned by `webhook-mission-route.test.ts`, "a body over 1 MiB is 413"); other
 * hooks are not capped here, so a proxy must. The per-hook `rateLimit` is the server's existing one
 * and runs before this branch.
 */
export interface MissionRoute {
  status: number;
  body: Record<string, unknown>;
  /** Set when the refusal is one the server reports to its rejection sink. */
  rejected?: 'unclassifiable_event';
}

// Keyed by string: the queue's refusal codes also include the self-wake ones, which a webhook
// never gets; those answer 422.
const REFUSAL_STATUS: Readonly<Record<string, number>> = {
  mission_not_found: 404,
  mission_not_active: 409,
  event_not_in_charter: 403,
  too_many_pending: 429,
};

export const DEFAULT_EVENT_HEADER = 'x-event-type';
export const DEFAULT_EVENT_FIELD = 'event';

/** Dotted-path read over plain objects — `'meta.event'` walks `meta` then
 *  `event`. Returns undefined at the first segment that is not a key on a
 *  plain object, so arrays and primitives simply yield nothing. */
export function lookupPath(obj: unknown, path: string): unknown {
  let current: unknown = obj;
  for (const segment of path.split('.')) {
    if (typeof current !== 'object' || current === null || Array.isArray(current)) return undefined;
    current = Reflect.get(current, segment);
  }
  return current;
}

function bodyField(rawBody: string, path: string): string | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawBody);
  } catch {
    return undefined;
  }
  const value = lookupPath(parsed, path);
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

export async function routeMissionWebhook(
  port: MissionWakePort | undefined,
  hookId: string,
  hook: Pick<WebhookConfig, 'mission' | 'events' | 'eventHeader' | 'eventField'>,
  header: (name: string) => string | undefined,
  rawBody: string,
): Promise<MissionRoute> {
  const fromHeader = header(hook.eventHeader ?? DEFAULT_EVENT_HEADER)?.trim();
  const event = fromHeader || bodyField(rawBody, hook.eventField ?? DEFAULT_EVENT_FIELD);
  if (!event) {
    return {
      status: 400,
      body: { error: 'cannot determine event type' },
      rejected: 'unclassifiable_event',
    };
  }
  if (hook.events && hook.events.length > 0 && !hook.events.includes(event)) {
    return { status: 200, body: { filtered: true, reason: 'event' } };
  }
  if (!port || !hook.mission) return { status: 503, body: { error: 'missions_unavailable' } };
  // Keyed on the signed body only: `x-github-delivery` is not covered by the HMAC, so a replayer
  // could mint a fresh one per replay (`webhook-mission-route.test.ts`, "replayed under different delivery headers").
  const eventRef = `sha256:${createHash('sha256').update(rawBody).digest('hex')}`;
  const r = await port
    .enqueue({
      missionId: hook.mission,
      source: 'event',
      reason: `webhook ${hookId}: ${event}`,
      trigger: { kind: 'github', hook: hookId, event },
      eventRef,
    })
    .catch(() => null);
  // The write lock stayed busy or the queue threw: the sender may retry (the same body dedupes).
  if (r === null) return { status: 503, body: { error: 'missions_busy' } };
  if (!r.ok) return { status: REFUSAL_STATUS[r.code] ?? 422, body: { error: r.code } };
  return { status: 202, body: { queued: true, wakeupId: r.wakeupId, duplicate: r.duplicate } };
}
