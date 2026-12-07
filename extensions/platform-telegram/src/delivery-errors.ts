import type { DeliveryResult } from '@ethosagent/types';

// Bot API error classification and the `DeliveryResult` shapes built from it. Pinned by
// `__tests__/send-delivery.test.ts`, `__tests__/edit-not-modified.test.ts`.

/**
 * Bot API 400 descriptions that no retry fixes: the chat is gone, or the bot
 * lacks the right to post in it until an operator changes that.
 */
const PERMANENT_TELEGRAM_400 =
  /chat not found|not enough rights to send|need administrator rights|CHAT_WRITE_FORBIDDEN|CHAT_RESTRICTED/i;

/**
 * Does `err` (grammy's `GrammyError`, read by shape: `error_code` +
 * `description`) say this bot can never post to this chat as things stand?
 * Every 403 does — blocked, kicked, user deactivated, can't initiate, not a
 * member — and so do the 400s in {@link PERMANENT_TELEGRAM_400}. A 429 or a
 * 5xx is transient, and any other 400 (message too long, bad markup) is about
 * this message, not the chat.
 */
export function isPermanentTelegramError(err: unknown): boolean {
  if (typeof err !== 'object' || err === null) return false;
  const code = 'error_code' in err ? err.error_code : undefined;
  const description = 'description' in err ? err.description : undefined;
  if (code === 403) return true;
  return (
    code === 400 && typeof description === 'string' && PERMANENT_TELEGRAM_400.test(description)
  );
}

/**
 * Did the Bot API refuse the bot TOKEN itself? It answers a wrong or revoked
 * token with 401 Unauthorized and a malformed one with 404 Not Found, on every
 * method. Read by grammy's `GrammyError` shape (`error_code`); a network
 * failure has no `error_code` and is never this.
 */
export function isRejectedTelegramToken(err: unknown): boolean {
  if (typeof err !== 'object' || err === null) return false;
  const code = 'error_code' in err ? err.error_code : undefined;
  return code === 401 || code === 404;
}

/**
 * The error `start()` throws for a refused token: carries `permanent: true`,
 * so the gateway's adapter-start retry (`isPermanentAdapterStartError`,
 * apps/ethos/src/commands/gateway-adapters.ts) gives up instead of retrying for ever.
 */
export function telegramTokenRejected(err: unknown): Error & { permanent: true } {
  const detail = err instanceof Error ? err.message : String(err);
  return Object.assign(new Error(`Telegram refused the bot token: ${detail}`, { cause: err }), {
    permanent: true as const,
  });
}

/**
 * Telegram's 400 for an edit whose text and markup equal what is on screen.
 * The content is already there, so callers treat it as success (plan
 * telegram-live-cards D14; pinned by `__tests__/edit-not-modified.test.ts`).
 */
export function isNotModifiedTelegramError(err: unknown): boolean {
  const message = err instanceof Error ? err.message : typeof err === 'string' ? err : '';
  return /message is not modified/i.test(message);
}

/** `{ ok: false }` for a failed Bot API call, marked `permanent` when it is. */
export function telegramFailure(err: unknown): DeliveryResult {
  const error = err instanceof Error ? err.message : String(err);
  return isPermanentTelegramError(err)
    ? { ok: false, error, permanent: true }
    : { ok: false, error };
}

/**
 * Once any part of a reply has reached the chat, report it delivered: the
 * gateway's delivery sweep redelivers a whole `ok: false` reply, which would
 * re-post the parts that landed on every retry. The lost tail is named in
 * `error`.
 */
export function telegramPartial(ids: string[], total: number, err: unknown): DeliveryResult {
  const error = err instanceof Error ? err.message : String(err);
  return {
    ok: true,
    messageId: ids[0],
    error: `partial: ${ids.length} of ${total} chunks delivered; ${error}`,
  };
}
