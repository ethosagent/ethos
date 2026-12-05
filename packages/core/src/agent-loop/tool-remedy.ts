// Core renders a failed tool result's `remedy` (plan actionable-failures §4.4, D3).
//
// The block is framework-rendered from a validated structured field (never from the `error`
// string): the structure, position and caps are framework-controlled, but the CONTENT is set by
// the tool or backend that produced the remedy (plan K9). It is appended AFTER the
// `===TOOL_RESULT_END===` fence and outside `</untrusted>`. Pinned by
// packages/core/src/__tests__/tool-remedy-render.test.ts.

import { remedyOf } from '@ethosagent/types';

/** The tool a `safeToAutoApply` remedy points the model at (extensions/tools-debug). */
export const APPLY_REMEDY_TOOL = 'apply_remedy';

/** Built-in names no plugin may register (`DefaultToolRegistry.register`); both are resolved BY NAME elsewhere. */
export const RESERVED_BUILTIN_TOOL_NAMES: readonly string[] = [APPLY_REMEDY_TOOL];

const WHERE: Record<'host' | 'config', string> = {
  host: 'the host running Ethos (not your sandbox)',
  config: 'config.yaml of the host running Ethos (not your sandbox)',
};

const FENCE_TOKENS = /===TOOL_RESULT_|<\/?untrusted/gi;
// biome-ignore lint/suspicious/noControlCharactersInRegex: flattening control characters is the point
const LINE_BREAKS_AND_CONTROLS = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g;

/**
 * One line, no control or line-separator character, no fence or untrusted-tag sequence. The strip
 * loops so a removal cannot splice a new token together. Pinned by the `cleanRemedyText` cases in
 * tool-remedy-render.test.ts.
 */
export function cleanRemedyText(text: string): string {
  let out = text.replace(LINE_BREAKS_AND_CONTROLS, ' ');
  for (let prev = ''; prev !== out; ) {
    prev = out;
    out = out.replace(FENCE_TOKENS, '');
  }
  return out;
}

/**
 * Escapes the remedy block header inside tool OUTPUT. Output from `terminal` and similar tools can
 * reach the model unfenced, so text that ends in a forged `[ethos remedy ...]` block would look
 * like the real one. Applied to every result's content before the real block is appended, so the
 * only intact header the model sees is the framework's. Pinned by the "forged remedy headers"
 * cases in tool-remedy-render.test.ts. Same zero-width-space escape as `===TOOL_RESULT_START`.
 */
export function neutraliseRemedyHeader(text: string): string {
  return text.replace(/\[(\s*ethos\s+remedy)/gi, '[\u200b$1');
}

export interface RenderRemedyOptions {
  /**
   * Whether `apply_remedy` is in THIS TURN's tool set (the registry's `toDefinitions` for the turn's
   * allowed tools and filters, not merely registered by name). Called only for a `safeToAutoApply`
   * remedy, so the registry scan is paid only then. Absent -> the `Auto-apply` line is never
   * rendered. Pinned by the "Auto-apply line" cases in tool-remedy-render.test.ts.
   */
  applyRemedyOffered?: () => boolean;
}

/**
 * The remedy block for a failed result, or undefined when `result` carries no valid remedy.
 * `remedyOf` re-validates the shape and caps, so a malformed remedy from a plugin tool is dropped
 * rather than rendered. The `Auto-apply` line (plan actionable-failures §4.8) is added only for a
 * `safeToAutoApply` remedy while `apply_remedy` is offered this turn. The line is part of the
 * persisted tool_result, so a replay shows the bytes the model saw, whatever the toolset is later.
 */
export function renderRemedyBlock(
  toolName: string,
  result: unknown,
  opts: RenderRemedyOptions = {},
): string | undefined {
  const remedy = remedyOf(result);
  if (!remedy) return undefined;
  const lines = [
    `[ethos remedy ${cleanRemedyText(remedy.id)} · from ${cleanRemedyText(toolName)}]`,
    `Where: ${WHERE[remedy.where]}`,
  ];
  if (remedy.command !== undefined) lines.push(`Fix: ${cleanRemedyText(remedy.command)}`);
  lines.push(`Why: ${cleanRemedyText(remedy.summary)}`);
  if (remedy.safeToAutoApply && opts.applyRemedyOffered?.() === true) {
    // `remedy.id` is SCREAMING_SNAKE by `remedyOf`, so it carries no fence or control character.
    lines.push(
      `Auto-apply: you can call apply_remedy with id ${remedy.id}; the user must approve it first`,
    );
  }
  return lines.join('\n');
}
