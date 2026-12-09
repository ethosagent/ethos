import type { MissionEvent } from '@ethosagent/types';

/** A mission event's payload as an object; `{}` when the JSON is malformed or not an object. */
export function payloadOf(e: Pick<MissionEvent, 'payloadJson'>): Record<string, unknown> {
  try {
    const p: unknown = JSON.parse(e.payloadJson);
    return typeof p === 'object' && p !== null && !Array.isArray(p)
      ? (p as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

/** `text` on one line, cut to `max` characters with a trailing ellipsis. */
export const clipLine = (text: string, max: number): string => {
  const line = text.replace(/\s+/g, ' ').trim();
  return line.length > max ? `${line.slice(0, max - 1)}…` : line;
};

/** `v` when it is a non-empty string. */
export const str = (v: unknown): string | undefined =>
  typeof v === 'string' && v !== '' ? v : undefined;
