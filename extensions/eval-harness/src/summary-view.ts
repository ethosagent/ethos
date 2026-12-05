// plan 02 G1: reading a run's stored `summary_json` (`RunSummary`) back as
// per-suite scores. The one parser behind `ethos eval trend`, `ethos status`
// and the web `evalSuite.*` RPCs (all through @ethosagent/wiring), so every
// surface shows the same numbers. Pinned by `__tests__/summary-view.test.ts`.

import { z } from 'zod';

const SummaryScoreSchema = z.object({
  suiteId: z.string(),
  split: z.string(),
  status: z.string(),
  tasks: z.number(),
  pass1: z.number(),
  ci95: z.tuple([z.number(), z.number()]),
  attempts: z.number().optional(),
  flakyTasks: z.number().optional(),
  costMedianUsd: z.number().optional(),
  costPerPassUsd: z.number().nullable().optional(),
  latencyP50Ms: z.number().optional(),
  latencyP90Ms: z.number().optional(),
  infraErrorRate: z.number().optional(),
  coverage: z.number().optional(),
});

/** One `perSuite` entry of a stored run summary, as far as a reader can trust it. */
export type SummaryScore = z.infer<typeof SummaryScoreSchema>;

const SummaryShape = z.object({ perSuite: z.array(z.unknown()) });

/** Every well-formed `perSuite` entry of `summaryJson`; `[]` when it is absent or unreadable. */
export function parseSummaryScores(summaryJson: string | undefined): SummaryScore[] {
  if (summaryJson === undefined) return [];
  let raw: unknown;
  try {
    raw = JSON.parse(summaryJson);
  } catch {
    return [];
  }
  const summary = SummaryShape.safeParse(raw);
  if (!summary.success) return [];
  const out: SummaryScore[] = [];
  for (const entry of summary.data.perSuite) {
    const parsed = SummaryScoreSchema.safeParse(entry);
    if (parsed.success) out.push(parsed.data);
  }
  return out;
}

/** The suite's headline score: its combined (`split: all`) entry, else its first; null when none. */
export function suiteHeadline(
  summaryJson: string | undefined,
  suiteId: string,
): SummaryScore | null {
  const own = parseSummaryScores(summaryJson).filter((s) => s.suiteId === suiteId);
  return own.find((s) => s.split === 'all') ?? own[0] ?? null;
}
