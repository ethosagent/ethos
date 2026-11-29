// Cheap token estimator — char-count / 4. Used by the context engines to
// decide when to compact. Anthropic and OpenAI tokenizers are not available
// at compaction time without a network round-trip, and 4 chars/token is the
// industry rule of thumb that's close enough for budget gates.

import type { Message, MessageContent } from '@ethosagent/types';

const CHARS_PER_TOKEN = 4;

/**
 * Fixed per-image token estimate. Image blocks reach the main loop as
 * tool-result screenshots (desktop computer use) and steer images, so they
 * flow through the compaction gate and currentTurnFitError. Cost is by pixel
 * area, not base64 length: Anthropic bills ceil(w/28)*ceil(h/28) visual tokens,
 * ~1,334 for a 1280x800 screenshot, rounded up to 1,600. Counting data.length
 * would over-count by orders of magnitude. Pinned by
 * packages/core/src/__tests__/token-estimator.test.ts.
 */
export const IMAGE_TOKEN_ESTIMATE = 1600;

export function estimateTokens(text: string): number {
  if (!text) return 0;
  return Math.ceil(text.length / CHARS_PER_TOKEN);
}

function messageContentChars(content: string | MessageContent[]): number {
  if (typeof content === 'string') return content.length;
  let total = 0;
  for (const block of content) {
    if (block.type === 'text') total += block.text.length;
    else if (block.type === 'tool_use')
      total += JSON.stringify(block.input).length + block.name.length;
    else if (block.type === 'tool_result') total += block.content.length;
    else if (block.type === 'image') total += IMAGE_TOKEN_ESTIMATE * CHARS_PER_TOKEN;
    // 'document' blocks are still uncounted (0): nothing places one on a
    // Message that flows through compaction today. If that changes, add a
    // per-page estimate here; data.length would over-count by ~4x.
  }
  return total;
}

export function estimateMessageTokens(message: Message): number {
  return Math.ceil(messageContentChars(message.content) / CHARS_PER_TOKEN);
}

export function estimateMessagesTokens(input: Message | Message[] | string): number {
  if (typeof input === 'string') return estimateTokens(input);
  if (Array.isArray(input)) {
    let total = 0;
    for (const m of input) total += estimateMessageTokens(m);
    return total;
  }
  return estimateMessageTokens(input);
}

/**
 * Raw character count for the same content `estimateMessagesTokens` measures,
 * WITHOUT the char/4 divide or per-message rounding. Used only by the
 * compaction gate's per-model `charsPerToken` path so it can divide the true
 * char total by the model's tokenizer ratio. The token estimators above stay
 * the exact char/4 gate used everywhere else.
 */
export function estimateMessagesChars(input: Message | Message[] | string): number {
  if (typeof input === 'string') return input.length;
  if (Array.isArray(input)) {
    let total = 0;
    for (const m of input) total += messageContentChars(m.content);
    return total;
  }
  return messageContentChars(input.content);
}
