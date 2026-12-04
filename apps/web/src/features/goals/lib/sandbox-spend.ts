import { z } from 'zod';

// The runner writes one cumulative `{ source: 'sandbox', activeSeconds, costUsd }` usage event per
// attempt end (extensions/goal-runner GoalWorkspaceHooks.recordUsage). LLM usage events carry no
// `source`, so they never match.
const SandboxUsage = z.object({
  source: z.literal('sandbox'),
  costUsd: z.number().nonnegative(),
  activeSeconds: z.number().nonnegative(),
});

export type SandboxSpend = z.infer<typeof SandboxUsage>;

interface GoalEventLike {
  eventType: string;
  payload: unknown;
}

/** The latest valid sandbox usage event (cumulative), or null. Malformed payloads are skipped. */
export function sandboxSpendFromEvents(events: readonly GoalEventLike[]): SandboxSpend | null {
  for (let i = events.length - 1; i >= 0; i--) {
    const e = events[i];
    if (e?.eventType !== 'usage') continue;
    const parsed = SandboxUsage.safeParse(e.payload);
    if (parsed.success) return parsed.data;
  }
  return null;
}
