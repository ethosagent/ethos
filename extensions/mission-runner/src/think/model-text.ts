import type { MissionEvent } from '@ethosagent/types';
import { z } from 'zod';

// No control character (newline, tab, ESC...) and no line or paragraph separator in model text: it is
// shown to the owner inside an approval, a note or a backlog item, and a newline would let it forge a
// line such as "Spec sha:" or "Check: none needed". Enforced by `Text` (model answers) and `oneLine`
// (text from other sources); pinned by `version-review-fixes.test.ts`, `drift.test.ts` and
// `feature-discovery-review.test.ts`.
// `\p{Cf}` (bidi overrides, zero-width) is covered too (MSN-004, `format-chars.test.ts`).
const NO_CONTROL = /^[^\p{Cc}\p{Cf}\p{Zl}\p{Zp}]*$/u;
const CONTROL_RUN = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]+/gu;

/** A non-empty single-line string of at most `max` characters. */
export const Text = (max: number) => z.string().min(1).max(max).regex(NO_CONTROL);

/** `s` with each run of control or separator characters turned into one space, trimmed, cut to `max`. */
export const oneLine = (s: string, max: number): string =>
  s.replace(CONTROL_RUN, ' ').trim().slice(0, max).trim();

/** The `fyi` event payloads that parse as `schema`, oldest first. An event of another shape is not ours and is skipped. */
export function fyiPayloads<T>(events: readonly MissionEvent[], schema: z.ZodType<T>): T[] {
  const out: T[] = [];
  for (const e of events) {
    if (e.kind !== 'fyi') continue;
    let json: unknown;
    try {
      json = JSON.parse(e.payloadJson);
    } catch {
      continue;
    }
    const p = schema.safeParse(json);
    if (p.success) out.push(p.data);
  }
  return out;
}
