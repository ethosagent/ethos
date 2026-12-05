// Goal status facts both goal pages read, so a new status is added in one place.

/** Statuses a goal never leaves on its own (the pages show Output / Retry for these). */
export const TERMINAL_STATUSES: ReadonlySet<string> = new Set([
  'completed',
  'failed',
  'cancelled',
  'interrupted',
  'exhausted',
]);

/** The two statuses a goal is parked in for a person: its checks (awaiting_approval) or its result (needs_review). */
export const PARKED_STATUS_CONFIG: Record<string, { color: string; label: string; icon: string }> =
  {
    awaiting_approval: { color: 'var(--warning)', label: 'Awaiting approval', icon: '!' },
    needs_review: { color: 'var(--warning)', label: 'Needs review', icon: '!' },
  };
