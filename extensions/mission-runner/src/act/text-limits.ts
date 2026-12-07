/**
 * Cut `s` to at most `max` UTF-16 code units. Same semantics as the private `clip` in
 * `grant-gate.ts` (which switches to this helper later). Audit payload fields come from model
 * arguments, so every one is clipped before it is stored; pinned by
 * `packages/wiring/src/__tests__/yolo-standard-mode.test.ts` ("decision payload is clipped") and
 * `__tests__/text-limits.test.ts`.
 */
export const clipText = (s: string, max: number): string => (s.length > max ? s.slice(0, max) : s);
