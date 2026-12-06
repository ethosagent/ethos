/**
 * True when the server answered 409 (`charter_conflict`, `settings_conflict`): the page the owner is
 * looking at is older than what is saved. The oRPC client error carries `code: 'CONFLICT'`; the
 * message prefix is the fallback. Pinned by `__tests__/conflict.test.ts`.
 */
export function isConflictError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  if (Reflect.get(err, 'code') === 'CONFLICT') return true;
  const message: unknown = Reflect.get(err, 'message');
  return typeof message === 'string' && /^(charter|settings)_conflict\b/.test(message);
}

export const CHARTER_RELOAD_TEXT =
  'This charter changed after you opened it, so nothing was saved. Reload the page to see the latest, then make your edit again.';
export const SETTINGS_RELOAD_TEXT =
  'These limits changed after you opened this page, so nothing was saved. Reload the page to see the latest, then make your change again.';
export const ACTIVATE_RELOAD_TEXT =
  'This charter changed after you opened the page, so the mission was not started. Reload the page, read the charter, then start it again.';
