import { redactString } from '@ethosagent/safety-redact';

// The pause and stop reasons of the state machine: checked, redacted and cut before any event is
// appended. Split from state-machine.ts (size limit); `MissionStateMachine` is the only caller.

/** Longest pause or stop message kept; a longer one is cut (the code carries the meaning). */
export const MAX_REASON_CHARS = 500;

export type Reason<C> = { code: C; message: string };

/** A high surrogate without its low half, or a low one without its high half. */
const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;

/** First `MAX_REASON_CHARS` code points of `text`; never splits a surrogate pair. */
export function clip(text: string): string {
  const points = Array.from(text);
  const cut = points.length <= MAX_REASON_CHARS ? text : points.slice(0, MAX_REASON_CHARS).join('');
  return cut.replace(LONE_SURROGATE, '�');
}

/**
 * A reason with a valid code and a string message REDACTED first, then cut to `MAX_REASON_CHARS`
 * code points (cutting first would leave half a secret the redactor no longer recognises).
 * Throws before any event.
 */
export function checkReason<C extends string>(
  reason: Reason<C> | null | undefined,
  codes: Record<C, true>,
  what: 'pause' | 'stop',
  patterns: string[] | undefined,
): Reason<C> | null | undefined {
  if (reason === null || reason === undefined) return reason;
  if (typeof reason !== 'object') throw new Error(`invalid_reason_code: ${what} reason`);
  if (typeof reason.code !== 'string' || !Object.hasOwn(codes, reason.code)) {
    throw new Error(`invalid_reason_code: ${what} code "${String(reason.code)}"`);
  }
  if (typeof reason.message !== 'string') {
    throw new Error(`invalid_reason_message: ${what} message must be a string`);
  }
  return { code: reason.code, message: clip(redactString(reason.message, patterns)) };
}
