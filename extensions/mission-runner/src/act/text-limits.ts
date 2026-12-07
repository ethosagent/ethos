/**
 * Cut `s` to at most `max` UTF-16 code units. Audit payload fields come from model arguments, so
 * every one is clipped before it is stored (`blocked-audit.ts`, `yolo.ts`); pinned by
 * `packages/wiring/src/__tests__/yolo-standard-mode.test.ts` ("decision payload is clipped") and
 * `__tests__/text-limits.test.ts`.
 */
export const clipText = (s: string, max: number): string => (s.length > max ? s.slice(0, max) : s);
