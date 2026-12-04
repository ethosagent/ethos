import type { Message, MessageContent, ToolResult } from '@ethosagent/types';
import { VISION_IMAGE_MAX_BYTES } from '@ethosagent/types';

/** Decoded byte length of a base64 string (padding-aware, no allocation). */
function base64DecodedBytes(data: string): number {
  const pad = data.endsWith('==') ? 2 : data.endsWith('=') ? 1 : 0;
  return Math.floor((data.length * 3) / 4) - pad;
}

/**
 * Image blocks built by {@link resultImageContent}. D9 ages only these, never a steer
 * attachment appended to the same user message. A WeakSet rather than a block field because
 * `MessageContent` is a frozen contract; it holds only in-process block identity, which is all
 * the in-run `llmMessages` array carries (the persisted rows hold no image bytes). Pinned by
 * __tests__/run-image-aging.test.ts.
 */
const RESULT_IMAGE_BLOCKS = new WeakSet<object>();

export function isResultImageBlock(
  block: MessageContent,
): block is Extract<MessageContent, { type: 'image' }> {
  return block.type === 'image' && RESULT_IMAGE_BLOCKS.has(block);
}

/**
 * D7 — `ToolResult.images` as message blocks. A model that cannot read images
 * gets one text line per image; an image over `VISION_IMAGE_MAX_BYTES`
 * (decoded) becomes a too-large line. Pinned by
 * __tests__/tool-result-images.test.ts.
 */
export function resultImageContent(
  images: NonNullable<Extract<ToolResult, { ok: true }>['images']>,
  canReadImages: boolean,
): MessageContent[] {
  return images.map((image): MessageContent => {
    if (!canReadImages) {
      return { type: 'text', text: '[screenshot not sent — this model cannot read images]' };
    }
    if (base64DecodedBytes(image.data) > VISION_IMAGE_MAX_BYTES) {
      return { type: 'text', text: '[screenshot not sent — too large]' };
    }
    const block: MessageContent = {
      type: 'image',
      mediaType: image.mediaType,
      data: image.data,
      ...(image.filename ? { filename: image.filename } : {}),
    };
    RESULT_IMAGE_BLOCKS.add(block);
    return block;
  });
}

/**
 * `after_tool_call` payloads reach hosted plugins over IPC and audit hooks; a
 * screenshot's base64 (megabytes) must not ride along. `HookPayloads` carries the
 * frozen `ToolResult`, which has no slot for metadata, so `images` is omitted.
 * Pinned by __tests__/after-tool-call-images.test.ts.
 */
export function hookResult(result: ToolResult): ToolResult {
  if (!result.ok || !result.images) return result;
  const { images: _images, ...rest } = result;
  return rest;
}

/**
 * The observability and hook copy of `llmMessages` (`before_llm_call`, `after_llm_call`, the request
 * dump store): every image block becomes a one-line placeholder, because its base64 is megabytes per
 * screenshot and those payloads reach hosted plugins over IPC and persistent stores. Returns a copy;
 * the array the model is called with is never touched. Pinned by
 * __tests__/llm-payload-images.test.ts.
 */
export function hookMessages(messages: Message[]): Message[] {
  return messages.map((m) => {
    if (typeof m.content === 'string' || !m.content.some((b) => b.type === 'image')) return m;
    return {
      ...m,
      content: m.content.map(
        (b): MessageContent =>
          b.type === 'image'
            ? {
                type: 'text',
                text: `[image ${b.mediaType} ${base64DecodedBytes(b.data)}B${b.filename ? ` ${b.filename}` : ''}]`,
              }
            : b,
      ),
    };
  });
}
