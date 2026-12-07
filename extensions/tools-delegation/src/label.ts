import type { ToolResult } from '@ethosagent/types';

/**
 * A delegated child's label is a segment of its session key (`<key>:sub:<label>:...`, `:moa:<label>:...`,
 * `:job:`), so it is slug-restricted: a label cannot smuggle a `:` segment separator and forge a key
 * (`childContainedCtx` in packages/wiring reads `:job:` / `:sub:` out of it). Enforcers: this check,
 * called by `delegate_task`, `mixture_of_agents` and the background job spawn in index.ts; pinned by
 * `__tests__/label-slug.test.ts`.
 */
export const LABEL_RE = /^[a-z0-9-]{1,32}$/;

/** The refusal for a label that is not a slug, else `null` (also for no label). */
export function labelRefusal(label: string | undefined): ToolResult | null {
  return label === undefined || LABEL_RE.test(label)
    ? null
    : { ok: false, code: 'input_invalid', error: 'label must match [a-z0-9-]{1,32}' };
}
