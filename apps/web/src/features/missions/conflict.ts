/**
 * The refusal reason the server attached to an oRPC error (`ORPCError.data.reason`, set by
 * `refusal()` and `saveSettings` in `apps/web-api/src/services/missions.service.ts`). Null when the
 * error carries none.
 */
export function errorReason(err: unknown): string | null {
  if (!err || typeof err !== 'object') return null;
  const data: unknown = Reflect.get(err, 'data');
  if (!data || typeof data !== 'object') return null;
  const reason: unknown = Reflect.get(data, 'reason');
  return typeof reason === 'string' ? reason : null;
}

const RELOAD_REASONS: readonly string[] = [
  'charter_conflict',
  'settings_conflict',
  'constitution_conflict',
];

/**
 * True only when the page the owner is looking at is older than what is saved: the server's
 * `data.reason` is a charter, settings or constitution conflict. Any other 409
 * (`missions_disabled`, `illegal_transition`, `max_concurrent_reached`, all 409 with `data.reason` from
 * `refusal()`; `missions-rpc.test.ts` "max_concurrent_reached is 409") is not "reload".
 * Pinned by `__tests__/conflict.test.ts`.
 */
export function isConflictError(err: unknown): boolean {
  const reason = errorReason(err);
  return reason !== null && RELOAD_REASONS.includes(reason);
}

export const MISSIONS_OFF_TEXT = 'Missions are off. Turn them on in Settings \u2192 Missions.';

/**
 * What to show for a failed mission write: the reload text for a stale page, a plain sentence for
 * `missions_disabled`, else the server's own message without its `reason: ` prefix.
 */
export function missionErrorText(err: unknown, reloadText: string): string {
  if (isConflictError(err)) return reloadText;
  const reason = errorReason(err);
  if (reason === 'missions_disabled') return MISSIONS_OFF_TEXT;
  const message = err instanceof Error ? err.message : '';
  if (message === '') return 'Something went wrong.';
  return reason !== null && message.startsWith(`${reason}: `)
    ? message.slice(reason.length + 2)
    : message;
}

export const CHARTER_RELOAD_TEXT =
  'This charter changed after you opened it, so nothing was saved. Reload the page to see the latest, then make your edit again.';
export const SETTINGS_RELOAD_TEXT =
  'These limits changed after you opened this page, so nothing was saved. Reload the page to see the latest, then make your change again.';
export const ACTIVATE_RELOAD_TEXT =
  'This charter changed after you opened the page, so the mission was not started. Reload the page, read the charter, then start it again.';
