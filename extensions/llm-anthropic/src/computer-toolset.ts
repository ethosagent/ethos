// ---------------------------------------------------------------------------
// Anthropic native computer toolset (`computer_toolset_20260801`), plan 08 Task 7.1 / D1.
//
// The `desktop_*` tools stay ordinary Ethos tools. On a supported model the request swaps their
// schemas for the toolset entry, an inbound member call is mapped back to the generic tool name
// (so execution, approval, recording and injection defence share one path), and history replay
// re-serializes the generic call as the member the API expects. `CompletionChunk` and
// `MessageContent` are unchanged. The member map is data handed in by wiring
// (`DESKTOP_NATIVE_MAP`, extensions/tools-desktop/src/native-map.ts); this package never imports it.
//
// Facts: https://platform.claude.com/docs/en/agents-and-tools/tool-use/computer-use-tool, read
// 2026-11-28: no beta header; the entry takes only `type`, `configs`, `cache_control`,
// `allowed_callers` (no display fields: coordinates are in the pixel space of the screenshots we
// return); a member `tool_use` has `toolset_name: 'computer'` and its result must echo it.
// Pinned by __tests__/computer-toolset.test.ts.
// ---------------------------------------------------------------------------

import type Anthropic from '@anthropic-ai/sdk';
import type { Message, MessageContent, ToolDefinitionLite } from '@ethosagent/types';
import { normalizeClaudeModelId } from './model-id';

export const COMPUTER_TOOLSET_TYPE = 'computer_toolset_20260801';

/** The `toolset_name` the API puts on every member `tool_use` and requires on its `tool_result`. */
export const COMPUTER_TOOLSET_NAME = 'computer';

/** Models the docs say take the toolset (others return 400 for it). Matched exactly after normalisation. */
export const COMPUTER_TOOLSET_MODELS: readonly string[] = [
  'claude-fable-5-2',
  'claude-mythos-5-2',
  'claude-opus-5-5',
  'claude-sonnet-5-5',
  'claude-haiku-5-5',
];

export function supportsComputerToolset(model: string): boolean {
  const id = normalizeClaudeModelId(model);
  return id !== null && COMPUTER_TOOLSET_MODELS.includes(id);
}

/** One toolset member and the generic tool it runs. The shape `DESKTOP_NATIVE_MAP` entries have. */
export interface NativeMember {
  tool: string;
  mapArgs(input: Record<string, unknown>): Record<string, unknown>;
  /** Replay: whether this member is the one that would produce a stored generic call. Absent means always. */
  matches?(args: Record<string, unknown>): boolean;
  /** Replay: generic args -> member input. */
  unmapArgs(args: Record<string, unknown>): Record<string, unknown>;
}

export interface NativeToolsetConfig {
  /** Our toolset name (`Tool.toolset`), for the operator's benefit; the API's name is {@link COMPUTER_TOOLSET_NAME}. */
  toolset: string;
  type: typeof COMPUTER_TOOLSET_TYPE;
  map: Readonly<Record<string, NativeMember>>;
  /** Members with no generic tool; sent `enabled: false`. */
  disabled?: readonly string[];
}

export interface NativeToolsetEntry {
  type: typeof COMPUTER_TOOLSET_TYPE;
  configs?: Record<string, { enabled: false }>;
}

/** What one request does natively. Absent (`null`) means the generic schemas go out unchanged. */
export interface NativePlan {
  /** `tools` minus the generic schemas the toolset replaces. */
  tools: ToolDefinitionLite[];
  entry: NativeToolsetEntry;
  map: Readonly<Record<string, NativeMember>>;
}

export function planNativeToolset(
  configs: readonly NativeToolsetConfig[] | undefined,
  model: string,
  tools: readonly ToolDefinitionLite[],
): NativePlan | null {
  const cfg = configs?.find((c) => c.type === COMPUTER_TOOLSET_TYPE);
  if (!cfg || !supportsComputerToolset(model)) return null;
  const mapped = new Set(Object.values(cfg.map).map((m) => m.tool));
  const offered = new Set(tools.filter((t) => mapped.has(t.name)).map((t) => t.name));
  if (offered.size === 0) return null;
  const off = new Set(cfg.disabled ?? []);
  for (const [member, m] of Object.entries(cfg.map)) if (!offered.has(m.tool)) off.add(member);
  const configsOut: Record<string, { enabled: false }> = {};
  for (const member of [...off].sort()) configsOut[member] = { enabled: false };
  return {
    tools: tools.filter((t) => !mapped.has(t.name)),
    entry: {
      type: COMPUTER_TOOLSET_TYPE,
      ...(off.size > 0 ? { configs: configsOut } : {}),
    },
    map: cfg.map,
  };
}

/** An inbound member call that has no map entry surfaces under this name, and replay restores it. */
const UNMAPPED_PREFIX = `${COMPUTER_TOOLSET_NAME}.`;

/** Inbound: the generic tool name and args for a streamed member call. */
export function mapInbound(
  map: NativePlan['map'],
  member: string,
  input: Record<string, unknown>,
): { toolName: string; args: Record<string, unknown> } {
  const m = map[member];
  return m
    ? { toolName: m.tool, args: m.mapArgs(input) }
    : { toolName: `${UNMAPPED_PREFIX}${member}`, args: input };
}

function asRecord(v: unknown): Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v)
    ? Object.fromEntries(Object.entries(v))
    : {};
}

/** The member form of a stored `tool_use`, or null when it is not a desktop-toolset call. */
function toMemberCall(
  plan: NativePlan,
  name: string,
  input: unknown,
): { name: string; input: Record<string, unknown> } | null {
  const args = asRecord(input);
  if (name.startsWith(UNMAPPED_PREFIX))
    return { name: name.slice(UNMAPPED_PREFIX.length), input: args };
  for (const [member, m] of Object.entries(plan.map)) {
    if (m.tool === name && (m.matches?.(args) ?? true))
      return { name: member, input: m.unmapArgs(args) };
  }
  return null;
}

const STEP_IN_RESULT = /\[screenshot: desktop step (\d+)\]/;
const STEP_IN_FILENAME = /-(\d+)\.png$/;

/**
 * The `messages` of a native request. Same output as `toAnthropicBlock` for everything except
 * the toolset's calls: a stored generic call becomes its member (`toolset_name`), the `tool_result`
 * that answers it echoes `toolset_name`, and the screenshot the desktop tool attached (the `image`
 * block after the batch's results, `ToolResult.images`, plan 08 D7) moves into that result's content
 * as `[text, image]`. An image pairs with its result by the step number the desktop tools write in
 * both the result text (`[screenshot: desktop step N]`, tools-desktop `runAction` in
 * tools/common.ts) and the image filename (`desktop-<runSeq>-<step>.png`); an image that pairs with
 * nothing keeps its place after the results.
 */
export function nativeBlocks(
  plan: NativePlan,
  msg: Message & { content: MessageContent[] },
  ids: Set<string>,
  convert: (b: MessageContent) => Anthropic.ContentBlockParam,
): Anthropic.ContentBlockParam[] {
  const consumed = new Set<number>();
  return msg.content.flatMap((block, i): Anthropic.ContentBlockParam[] => {
    if (consumed.has(i)) return [];
    if (block.type === 'tool_use') {
      const call = toMemberCall(plan, block.name, block.input);
      if (!call) return [convert(block)];
      ids.add(block.id);
      const out = {
        type: 'tool_use',
        id: block.id,
        name: call.name,
        toolset_name: COMPUTER_TOOLSET_NAME,
        input: call.input,
      };
      return [out as unknown as Anthropic.ContentBlockParam];
    }
    if (block.type === 'tool_result' && ids.has(block.tool_use_id)) {
      const step = STEP_IN_RESULT.exec(block.content)?.[1];
      const imageAt =
        step === undefined
          ? -1
          : msg.content.findIndex(
              (b, j) =>
                b.type === 'image' &&
                !consumed.has(j) &&
                STEP_IN_FILENAME.exec(b.filename ?? '')?.[1] === step,
            );
      const content: Anthropic.ToolResultBlockParam['content'] = [
        { type: 'text', text: block.content },
      ];
      const image = imageAt >= 0 ? msg.content[imageAt] : undefined;
      if (image?.type === 'image') {
        consumed.add(imageAt);
        content.push({
          type: 'image',
          source: { type: 'base64', media_type: image.mediaType, data: image.data },
        });
      }
      const out = {
        type: 'tool_result',
        tool_use_id: block.tool_use_id,
        toolset_name: COMPUTER_TOOLSET_NAME,
        content,
        ...(block.is_error ? { is_error: true } : {}),
      };
      return [out as unknown as Anthropic.ContentBlockParam];
    }
    return [convert(block)];
  });
}

/** `providers.<n>` factory config is untyped; accept only well-formed toolsets, drop the rest. */
export function parseNativeToolsets(raw: unknown): NativeToolsetConfig[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const out: NativeToolsetConfig[] = [];
  for (const item of raw) {
    const cfg = asRecord(item);
    if (cfg.type !== COMPUTER_TOOLSET_TYPE || typeof cfg.toolset !== 'string') continue;
    const members = Object.entries(asRecord(cfg.map));
    const valid = members.every(([, v]) => {
      const m = asRecord(v);
      return (
        typeof m.tool === 'string' &&
        typeof m.mapArgs === 'function' &&
        typeof m.unmapArgs === 'function'
      );
    });
    if (!valid || members.length === 0) continue;
    out.push({
      toolset: cfg.toolset,
      type: COMPUTER_TOOLSET_TYPE,
      map: Object.fromEntries(members.map(([k, v]) => [k, toNativeMember(asRecord(v))])),
      ...(Array.isArray(cfg.disabled)
        ? { disabled: cfg.disabled.filter((d): d is string => typeof d === 'string') }
        : {}),
    });
  }
  return out.length > 0 ? out : undefined;
}

function toNativeMember(m: Record<string, unknown>): NativeMember {
  const { tool, mapArgs, unmapArgs, matches } = m;
  if (
    typeof tool !== 'string' ||
    typeof mapArgs !== 'function' ||
    typeof unmapArgs !== 'function'
  ) {
    throw new Error('native member is malformed');
  }
  return {
    tool,
    mapArgs: (i) => asRecord(mapArgs(i)),
    unmapArgs: (a) => asRecord(unmapArgs(a)),
    ...(typeof matches === 'function' ? { matches: (a) => matches(a) === true } : {}),
  };
}
