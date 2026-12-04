import type Anthropic from '@anthropic-ai/sdk';
import { estimateCost } from '@ethosagent/pricing';
import type { CompletionChunk } from '@ethosagent/types';
import { mapInbound, type NativePlan, type NativeToolsetEntry } from './computer-toolset';

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface AnthropicStreamParams {
  model: string;
  messages: Anthropic.MessageParam[];
  system?: Anthropic.TextBlockParam[];
  max_tokens: number;
  /** Generic tool schemas, plus the native toolset entry on a supported model (plan 08 Task 7.1). */
  tools?: Array<Anthropic.Tool | NativeToolsetEntry>;
  thinking?: Anthropic.ThinkingConfigParam;
  /** Presence §4 — adaptive-thinking effort (`anthropicModelCapabilities`). */
  output_config?: { effort: 'low' | 'medium' | 'high' };
  betas?: string[];
  /** Item 7 — server-side compaction (`compact_20260112`). Sent only with the
   *  `compact-2026-01-12` beta; its presence routes the call through the beta
   *  client (`anthropic-beta` header, same `/v1/messages` path), whose stream
   *  carries `compaction` content blocks. */
  context_management?: {
    edits: Array<{ type: 'compact_20260112'; trigger: { type: 'input_tokens'; value: number } }>;
  };
  stop_sequences?: string[];
  temperature?: number;
  top_p?: number;
  requestTokens?: { system: number; tools: number; messages: number };
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

export function toFinishReason(
  reason: string | null | undefined,
): 'end_turn' | 'tool_use' | 'max_tokens' | 'stop_sequence' {
  if (reason === 'tool_use') return 'tool_use';
  if (reason === 'max_tokens') return 'max_tokens';
  if (reason === 'stop_sequence') return 'stop_sequence';
  // The context window cut the output off (input + max_tokens over the
  // window) — the same consequence as the output cap, so the loop's max_tokens
  // handling (cut-off notice, truncated tool calls rejected) applies. Same
  // mapping as extensions/llm-bedrock/src/transport.ts `finishReasonOf`.
  // Pinned by __tests__/context-window-stop.test.ts.
  if (reason === 'model_context_window_exceeded') return 'max_tokens';
  return 'end_turn';
}

/** The `type: 'compaction'` entries of a beta `message_delta` usage's
 *  `iterations`, as `estimateCost` input. Absent on the non-beta stream. */
function compactionIterations(usage: unknown): Array<{
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheCreationTokens: number;
}> {
  const iterations = (usage as { iterations?: unknown } | undefined)?.iterations;
  if (!Array.isArray(iterations)) return [];
  const num = (v: unknown): number => (typeof v === 'number' ? v : 0);
  return iterations
    .filter((it): it is Record<string, unknown> => it?.type === 'compaction')
    .map((it) => ({
      inputTokens: num(it.input_tokens),
      outputTokens: num(it.output_tokens),
      cacheReadTokens: num(it.cache_read_input_tokens),
      cacheCreationTokens: num(it.cache_creation_input_tokens),
    }));
}

// ---------------------------------------------------------------------------
// Streaming transport
// ---------------------------------------------------------------------------

export async function* streamAnthropicMessages(
  client: Anthropic,
  params: AnthropicStreamParams,
  abortSignal?: AbortSignal,
  /** Plan 08 Task 7.1 — the member map of a native request. Without it a toolset `tool_use` is not translated. */
  native?: NativePlan['map'],
): AsyncGenerator<CompletionChunk> {
  const { requestTokens, ...rest } = params;

  // biome-ignore lint/suspicious/noExplicitAny: extended thinking params not yet in SDK types
  const streamParams: any = { ...rest };
  // Remove undefined optional fields so the SDK doesn't send them
  if (!streamParams.system) delete streamParams.system;
  if (!streamParams.tools || streamParams.tools.length === 0) delete streamParams.tools;
  if (!streamParams.thinking) delete streamParams.thinking;
  if (!streamParams.output_config) delete streamParams.output_config;
  if (!streamParams.betas) delete streamParams.betas;
  if (!streamParams.context_management) delete streamParams.context_management;
  if (!streamParams.stop_sequences) delete streamParams.stop_sequences;
  if (streamParams.temperature === undefined) delete streamParams.temperature;
  if (streamParams.top_p === undefined) delete streamParams.top_p;

  let inputTokens = 0;
  let cacheReadTokens = 0;
  let cacheCreationTokens = 0;
  let currentToolId: string | null = null;
  let currentBlockType: string | null = null;
  // Plan 08 Task 7.1 — a toolset member call is held until its input is complete, because the
  // generic tool name and args come from the map (`mapInbound`), not from the streamed JSON.
  let nativeCall: { id: string; member: string; json: string } | null = null;
  // Item 7 — the compaction block being streamed. The SDK's own accumulator
  // (`BetaMessageStream`, `compaction_delta`) appends `content` and REPLACES
  // `encrypted_content`; this mirrors it.
  let compaction: { content: string | null; encryptedContent: string | null } | null = null;

  // A beta request (server compaction) goes through the beta client
  // (`anthropic-beta` header, same `/v1/messages` path): only its stream
  // types carry `compaction` blocks and `compaction_delta` deltas.
  const stream = streamParams.betas
    ? client.beta.messages.stream(streamParams, { signal: abortSignal })
    : client.messages.stream(streamParams, { signal: abortSignal });

  try {
    for await (const event of stream) {
      switch (event.type) {
        case 'message_start': {
          // Cast to access optional cache token fields (added with prompt caching beta)
          const u = event.message.usage as Anthropic.Usage & {
            cache_read_input_tokens?: number;
            cache_creation_input_tokens?: number;
          };
          inputTokens = u.input_tokens;
          cacheReadTokens = u.cache_read_input_tokens ?? 0;
          cacheCreationTokens = u.cache_creation_input_tokens ?? 0;
          break;
        }

        case 'content_block_start': {
          const { content_block } = event;
          currentBlockType = content_block.type;
          const toolset =
            'toolset_name' in content_block && typeof content_block.toolset_name === 'string'
              ? content_block.toolset_name
              : undefined;
          if (content_block.type === 'tool_use' && native && toolset !== undefined) {
            nativeCall = { id: content_block.id, member: content_block.name, json: '' };
          } else if (content_block.type === 'tool_use') {
            currentToolId = content_block.id;
            yield {
              type: 'tool_use_start',
              toolCallId: content_block.id,
              toolName: content_block.name,
            };
          } else if (content_block.type === 'compaction') {
            compaction = {
              content: content_block.content,
              encryptedContent: content_block.encrypted_content,
            };
          }
          break;
        }

        case 'content_block_delta': {
          const { delta } = event;
          if (delta.type === 'text_delta') {
            yield { type: 'text_delta', text: delta.text };
          } else if (delta.type === 'input_json_delta' && nativeCall) {
            nativeCall.json += delta.partial_json;
          } else if (delta.type === 'input_json_delta' && currentToolId) {
            yield {
              type: 'tool_use_delta',
              toolCallId: currentToolId,
              partialJson: delta.partial_json,
            };
          } else if (delta.type === 'compaction_delta' && compaction) {
            if (delta.content !== null) {
              compaction.content = (compaction.content ?? '') + delta.content;
            }
            compaction.encryptedContent = delta.encrypted_content;
          } else if ((delta as { type: string; thinking?: string }).type === 'thinking_delta') {
            const thinking = (delta as { type: string; thinking: string }).thinking;
            yield { type: 'thinking_delta', thinking };
          }
          break;
        }

        case 'content_block_stop':
          if (currentBlockType === 'tool_use' && nativeCall && native) {
            const call = nativeCall;
            nativeCall = null;
            yield* nativeToolUseChunks(native, call);
          } else if (currentBlockType === 'tool_use' && currentToolId) {
            yield { type: 'tool_use_end', toolCallId: currentToolId, inputJson: '' };
            currentToolId = null;
          } else if (currentBlockType === 'compaction' && compaction) {
            yield { type: 'compaction', ...compaction };
            compaction = null;
          }
          currentBlockType = null;
          break;

        case 'message_delta': {
          const outputTokens = event.usage?.output_tokens ?? 0;
          // B2 — the server-assigned request id. On a STREAMING call the SDK
          // does not expose `_request_id` on anything we hold: that property is
          // attached to decoded JSON response bodies (the non-streaming
          // `messages.create` path). The streaming equivalent is
          // `MessageStream.request_id`, a typed public getter over the
          // `request-id` response header — no cast needed, unlike the cache
          // token fields read in `message_start`. It is populated when the
          // response connects, so it is set by the time this chunk is built.
          const providerRequestId = stream.request_id ?? undefined;
          const costEstimate = estimateCost(params.model, {
            inputTokens,
            outputTokens,
            cacheReadTokens,
            cacheCreationTokens,
          });
          // Item 7 — the top-level usage counts only the MESSAGE iteration; a
          // server compaction is its own sampling iteration, billed too and
          // reported only in `usage.iterations` on the beta stream.
          for (const it of compactionIterations(event.usage)) {
            costEstimate.costUsd += estimateCost(params.model, it).costUsd;
          }
          yield {
            type: 'usage',
            usage: {
              inputTokens,
              outputTokens,
              cacheReadTokens,
              cacheCreationTokens,
              estimatedCostUsd: costEstimate.costUsd,
              requestTokens,
            },
            metadata: {},
            costBasis: costEstimate.basis,
            ...(providerRequestId ? { providerRequestId } : {}),
          };
          if (event.delta.stop_reason) {
            yield { type: 'done', finishReason: toFinishReason(event.delta.stop_reason) };
          }
          break;
        }
      }
    }
  } finally {
    stream.abort();
  }
}

/** One held member call as `tool_use_*` chunks for the generic tool. Input the model sent that is not an object passes through unmapped, for the loop to reject. */
function* nativeToolUseChunks(
  native: NativePlan['map'],
  call: { id: string; member: string; json: string },
): Generator<CompletionChunk> {
  let input: unknown = {};
  let raw = call.json;
  if (raw.trim() !== '') {
    try {
      input = JSON.parse(raw);
    } catch {
      input = undefined;
    }
  } else {
    raw = '{}';
  }
  const mapped =
    typeof input === 'object' && input !== null && !Array.isArray(input)
      ? mapInbound(native, call.member, Object.fromEntries(Object.entries(input)))
      : null;
  const toolName = mapped?.toolName ?? native[call.member]?.tool ?? call.member;
  yield { type: 'tool_use_start', toolCallId: call.id, toolName };
  yield {
    type: 'tool_use_delta',
    toolCallId: call.id,
    partialJson: mapped ? JSON.stringify(mapped.args) : raw,
  };
  yield { type: 'tool_use_end', toolCallId: call.id, inputJson: '' };
}
