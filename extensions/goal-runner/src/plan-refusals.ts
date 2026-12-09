// What a planning turn's refused tool calls were, and the plain line a goal records when its planning turn drafted
// no checks (`runPlanningPhase`, plan-run.ts). Pinned by `__tests__/plan-no-checks.test.ts`.

/** At most this many refused calls are kept per planning phase. */
const REFUSED_MAX = 20;

/**
 * The short name of a refused call, from its tool error: the unattended approval gate words it as
 * "refused: this call needs a person's approval (<reason>) and no one is watching ..." (apps/web-api
 * `approval-hook.ts`). The name is the last parenthesised part of the reason (`inline interpreter eval (node -e)`
 * gives `node -e`); command substitution is shown as `$(…)`. Undefined for an error that is not a refusal.
 * A heuristic over the gate's wording: a reworded gate gives the whole reason, never a wrong name.
 */
export function refusedLabel(text: string | undefined): string | undefined {
  if (text === undefined || !text.startsWith('refused:')) return undefined;
  const reason = /needs a person's approval \((.+)\) and no one is watching/.exec(text)?.[1];
  if (reason === undefined) return 'a call that needs approval';
  const inner = /\(([^()]+)\)\s*$/.exec(reason)?.[1] ?? reason;
  return inner === 'command substitution' ? '$(…)' : inner;
}

/** Appends a refused call's name to `into`, up to `REFUSED_MAX`. */
export function noteRefused(into: string[], text: string | undefined): void {
  const label = refusedLabel(text);
  if (label !== undefined && into.length < REFUSED_MAX) into.push(label);
}

/**
 * The `plan_ready` summary of a planning turn that drafted no checks: "Planning drafted no checks (3 commands
 * refused: node -e, sh -c, $(…))", or without the parenthesis when nothing was refused.
 */
export function noChecksSummary(refused: readonly string[]): string {
  if (refused.length === 0) return 'Planning drafted no checks';
  const names = [...new Set(refused)].join(', ');
  const n = refused.length;
  return `Planning drafted no checks (${n} command${n === 1 ? '' : 's'} refused: ${names})`;
}
