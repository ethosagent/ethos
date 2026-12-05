// Typed remedies for failed tool results (plan actionable-failures §4.1).
//
// A typed backend error carries a `remedy`; the exec tools read it with
// `remedyOf` and put it on the failed `ToolResult`. Core renders it outside
// the untrusted fence (plan D3). The field is an additive optional member of
// the frozen Tool contract (CHANGELOG, "Tool contract: ... remedy"; pinned by
// `ToolResult failed-variant remedy` in tool-context-fields.test.ts).

export const REMEDY_SUMMARY_MAX = 300;
export const REMEDY_COMMAND_MAX = 500;

/** C0 and C1 controls (incl. NEL U+0085), DEL, and U+2028/U+2029. Any in `summary` or `command` is refused. */
// biome-ignore lint/suspicious/noControlCharactersInRegex: matching control characters is the point
const CONTROL_CHARS = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/;
const REMEDY_ID = /^[A-Z][A-Z0-9_]*$/;

export interface ToolRemedy {
  /** Stable SCREAMING_SNAKE id; equals the typed error's `code` (e.g. 'DOCKER_IMAGE_NOT_PULLED'). */
  id: string;
  /** One line for a human: what is wrong, what the fix does. At most REMEDY_SUMMARY_MAX chars. */
  summary: string;
  /** The exact command or config edit, verbatim. At most REMEDY_COMMAND_MAX chars, single line. */
  command?: string;
  /** Where the fix is applied. Never "inside your sandbox". */
  where: 'host' | 'config';
  /** True only for an idempotent, deterministic, non-destructive fix (plan D6). */
  safeToAutoApply: boolean;
}

/**
 * Structural read of `err.remedy`. Returns a fresh object holding only the
 * known fields, or undefined unless every field validates and fits its cap.
 * Pinned by packages/types/src/__tests__/remedy.test.ts.
 */
export function remedyOf(err: unknown): ToolRemedy | undefined {
  if (typeof err !== 'object' || err === null) return undefined;
  const r = (err as { remedy?: unknown }).remedy;
  if (typeof r !== 'object' || r === null) return undefined;
  const { id, summary, command, where, safeToAutoApply } = r as Record<string, unknown>;
  if (typeof id !== 'string' || !REMEDY_ID.test(id)) return undefined;
  if (
    typeof summary !== 'string' ||
    summary.length === 0 ||
    summary.length > REMEDY_SUMMARY_MAX ||
    CONTROL_CHARS.test(summary)
  ) {
    return undefined;
  }
  if (where !== 'host' && where !== 'config') return undefined;
  if (typeof safeToAutoApply !== 'boolean') return undefined;
  if (command === undefined) return { id, summary, where, safeToAutoApply };
  if (typeof command !== 'string' || command.length === 0) return undefined;
  if (command.length > REMEDY_COMMAND_MAX || CONTROL_CHARS.test(command)) return undefined;
  return { id, summary, command, where, safeToAutoApply };
}
