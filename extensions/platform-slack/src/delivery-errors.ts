// How a failed Slack Web API call is reported to the gateway's delivery ledger. Moved out of
// `adapter.ts` (size gate) with no behaviour change; pinned by ./__tests__/send-delivery.test.ts.

import type { DeliveryResult } from '@ethosagent/types';

/**
 * Slack Web API `error` codes no retry fixes: the channel is gone or archived,
 * the bot is not in it, or the workspace account is deactivated.
 */
const PERMANENT_SLACK_ERRORS = new Set([
  'channel_not_found',
  'not_in_channel',
  'is_archived',
  'account_inactive',
]);

/** The Web API error code (`data.error`) a failed call carries, if any. */
function slackErrorCode(err: unknown): string | undefined {
  if (typeof err !== 'object' || err === null || !('data' in err)) return undefined;
  const data = err.data;
  if (typeof data !== 'object' || data === null || !('error' in data)) return undefined;
  return typeof data.error === 'string' ? data.error : undefined;
}

/**
 * Does `err` (@slack/web-api's `slack_webapi_platform_error`, read by shape:
 * `data.error`) say this bot can never post here as things stand? Only the
 * codes in {@link PERMANENT_SLACK_ERRORS}; `ratelimited`, `internal_error` and
 * every transport failure are left to the gateway's backoff.
 */
function isPermanentSlackError(err: unknown): boolean {
  const code = slackErrorCode(err);
  return code !== undefined && PERMANENT_SLACK_ERRORS.has(code);
}

/** Web API codes meaning Slack rejected the request body itself, so a retry of it cannot succeed. */
const REFUSED_SLACK_SHAPES = new Set(['invalid_blocks', 'msg_too_long', 'invalid_arguments']);

export function isRefusedSlackShape(err: unknown): boolean {
  const code = slackErrorCode(err);
  return code !== undefined && REFUSED_SLACK_SHAPES.has(code);
}

/** `{ ok: false }` for a failed Web API call, marked `permanent` when it is. */
export function slackFailure(err: unknown): DeliveryResult {
  const error = err instanceof Error ? err.message : String(err);
  return isPermanentSlackError(err) ? { ok: false, error, permanent: true } : { ok: false, error };
}
