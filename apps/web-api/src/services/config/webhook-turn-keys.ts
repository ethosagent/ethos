import type { WebhookUpdateInput } from './types';

/**
 * Writes the keys of a webhook that shape an agent turn: `sessionKey`, `prefilter`,
 * `prefilterTimeoutSeconds`, `mode`. A STORED mission hook (`webhooks.<id>.mission`) runs no turn and
 * `buildWebhooks` (`packages/config/src/builders/webhooks.ts`) drops a hook that has both, so none is
 * written for it. Pinned by `config-webhook-mission.test.ts`, "a mission hook is read back ...".
 */
export function setWebhookTurnKeys(
  hookId: string,
  hook: WebhookUpdateInput,
  stored: Record<string, string>,
  set: (key: string, v: string | number) => void,
): void {
  if (stored[`webhooks.${hookId}.mission`] !== undefined) return;
  if (hook.sessionKey) set(`webhooks.${hookId}.sessionKey`, hook.sessionKey);
  if (hook.prefilter) set(`webhooks.${hookId}.prefilter`, hook.prefilter);
  if (hook.prefilterTimeoutSeconds !== undefined) {
    set(`webhooks.${hookId}.prefilterTimeoutSeconds`, hook.prefilterTimeoutSeconds);
  }
  if (hook.mode) set(`webhooks.${hookId}.mode`, hook.mode);
}
