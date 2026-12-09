import { z } from 'zod';

// The "seen" cursor of the chat report rows: an ISO `sentAt` in localStorage, one per personality.
// localStorage is user- and extension-writable, so it is read back through Zod and anything that is
// not an ISO time is "no cursor". Pinned by
// `components/chat/__tests__/mission-report-rows.test.ts`.

const SeenSchema = z.string().datetime();
const DAY_MS = 86_400_000;

export const seenKey = (personalityId: string): string =>
  `ethos.missionReports.seen.${personalityId}`;

/** The slice of `Storage` this module needs, so a test can pass a fake. */
export type SeenStorage = Pick<Storage, 'getItem' | 'setItem'>;

export function readSeen(storage: SeenStorage | null, personalityId: string): string | null {
  if (storage === null) return null;
  try {
    const parsed = SeenSchema.safeParse(storage.getItem(seenKey(personalityId)));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

/** Moves the cursor forward to `sentAt`; never back. Returns the cursor now in force. */
export function writeSeen(
  storage: SeenStorage | null,
  personalityId: string,
  sentAt: string,
): string {
  const current = readSeen(storage, personalityId);
  if (current !== null && current >= sentAt) return current;
  try {
    storage?.setItem(seenKey(personalityId), sentAt);
  } catch {
    // Storage full or blocked: the rows come back after a reload, which is the safe direction.
  }
  return sentAt;
}

/**
 * The rows still to show: sent after the cursor, or, with no cursor, in the last 24 hours.
 * Newest first, as the server sends them.
 */
export function unseenReports<T extends { sentAt: string }>(
  reports: readonly T[],
  seen: string | null,
  now: Date,
): T[] {
  const cursor = seen ?? new Date(now.getTime() - DAY_MS).toISOString();
  return reports.filter((r) => r.sentAt > cursor);
}

/** The browser's localStorage, or null where there is none (server render, blocked storage). */
export function browserStorage(): SeenStorage | null {
  try {
    return typeof window === 'undefined' ? null : window.localStorage;
  } catch {
    return null;
  }
}
