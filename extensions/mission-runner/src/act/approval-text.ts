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

/** One argument as a line value: plain text as is, anything with a control character quoted. */
const argText = (v: unknown): string =>
  typeof v === 'string' && !/\p{Cc}/u.test(v) ? v : (JSON.stringify(v) ?? 'null');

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
  const head = `May I run ${clipText(what, TOOL_MAX)}? ${clipText(input.reason, REASON_MAX).replace(/\p{Cc}+/gu, ' ')}`;
  const lines = Object.entries(args).map(([k, v]) => `${k}: ${argText(v)}`);
  return [head, ...lines, `Args sha: ${input.argsSha.slice(0, 12)}`].join('\n');
}
