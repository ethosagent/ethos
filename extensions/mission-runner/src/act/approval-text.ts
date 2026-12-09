import { canonicalJson } from '../charter';
import { sha256 } from '../sha256';
import { clipText } from './text-limits';

// What the owner is shown when a tool call needs their approval (plan missions, Task 2.6a). The
// text carries the call's REAL arguments, never a summary, because the answer approves exactly
// those arguments (`MissionDecisionService.takeApproval` compares the args hash). A text that is
// too long for a card is stored whole and approved on the web page or in the CLI only
// (`MissionDecisionService.ask`, `web_only`). Pinned by `__tests__/questions-binding.test.ts`.

const TOOL_MAX = 200;
const REASON_MAX = 500;

/** The hash an approval is bound to: the tool name and its arguments, key order ignored. */
export const argsShaOf = (toolName: string, args: unknown): string =>
  sha256(canonicalJson([toolName, args ?? {}]));

/** `\u{202e}`-style escape for each format character (bidi override, zero-width): JSON keeps them raw. */
const escapeFormat = (s: string): string =>
  s.replace(/\p{Cf}/gu, (c) => `\\u{${c.codePointAt(0)?.toString(16) ?? ''}}`);

/**
 * One argument as a line value: plain text as is, anything with a control or format character
 * quoted with the format characters escaped (MSN-004, pinned by `format-chars.test.ts`).
 */
const argText = (v: unknown): string =>
  typeof v === 'string' && !/[\p{Cc}\p{Cf}]/u.test(v)
    ? v
    : escapeFormat(JSON.stringify(v) ?? 'null');

export function approvalText(input: {
  toolName: string;
  target?: string;
  reason: string;
  args: unknown;
  argsSha: string;
}): string {
  const args =
    typeof input.args === 'object' && input.args !== null && !Array.isArray(input.args)
      ? (input.args as Record<string, unknown>)
      : { args: input.args };
  const what = input.target === undefined ? input.toolName : `${input.toolName} on ${input.target}`;
  const oneLine = (s: string, max: number): string =>
    clipText(s, max).replace(/[\p{Cc}\p{Cf}]+/gu, ' ');
  const head = `May I run ${oneLine(what, TOOL_MAX)}? ${oneLine(input.reason, REASON_MAX)}`;
  const lines = Object.entries(args).map(([k, v]) => `${k}: ${argText(v)}`);
  return [head, ...lines, `Args sha: ${input.argsSha.slice(0, 12)}`].join('\n');
}
