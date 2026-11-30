// localStorage that never throws (TR-7, NV-8). Private windows, blocked site data and
// previews make both the accessor and the calls throw, so every path catches and
// falls back. Stored values are JSON, narrowed with type guards: no `as`, and no zod,
// which must stay out of the client bundle (plan D3).

export interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

/** A thunk, because merely reading `window.localStorage` can throw. */
export type StorageGetter = () => StorageLike | null;

export const HINTS_KEY = 'ethos-guide:hints-dismissed';
export const TOUR_STEP_KEY = 'ethos-guide:tour-step';

/** The browser's storage. Call it through the helpers below, which catch. */
export const browserStorage: StorageGetter = () => globalThis.localStorage;

function read<T>(get: StorageGetter, key: string, guard: (v: unknown) => v is T): T | null {
  try {
    const raw = get()?.getItem(key);
    if (raw === null || raw === undefined) return null;
    const parsed: unknown = JSON.parse(raw);
    return guard(parsed) ? parsed : null;
  } catch {
    // Storage blocked, or the stored text is not JSON: treat as "nothing saved".
    return null;
  }
}

function write(get: StorageGetter, key: string, value: unknown): boolean {
  try {
    const storage = get();
    if (!storage) return false;
    storage.setItem(key, JSON.stringify(value));
    return true;
  } catch {
    // Quota, or storage blocked: the page works without persistence.
    return false;
  }
}

const isBoolean = (v: unknown): v is boolean => typeof v === 'boolean';
const isStep = (v: unknown): v is number => typeof v === 'number' && Number.isInteger(v) && v >= 0;

export function loadHintsDismissed(get: StorageGetter): boolean {
  return read(get, HINTS_KEY, isBoolean) === true;
}

export function saveHintsDismissed(get: StorageGetter): boolean {
  return write(get, HINTS_KEY, true);
}

/** The last tour step reached (0-based), or null when none is saved. */
export function loadTourStep(get: StorageGetter): number | null {
  return read(get, TOUR_STEP_KEY, isStep);
}

export function saveTourStep(get: StorageGetter, step: number): boolean {
  return write(get, TOUR_STEP_KEY, step);
}
