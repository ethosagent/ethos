import type { EscalationRecord, EscalationSummary } from '@ethosagent/eval-harness';
import { EthosError, type ModelTierName } from '@ethosagent/types';
import { c } from './eval-output';

// ---------------------------------------------------------------------------
// ethos eval local — qualify a local model against the committed evals/local
// suite. Thin wrapper over EvalRunner: runs the suite, aggregates pass rates by
// category (category = the `<category>/<name>` id prefix), and reports the
// tool-call repair rate from §4's `tool.repair` observability events.
// ---------------------------------------------------------------------------

export interface LocalOpts {
  model?: string;
  dataset: string;
  concurrency: number;
  /** `--tier deep`: force every task onto one tier, the always-deep arm. */
  tier?: ModelTierName;
}

export const TIERS: readonly ModelTierName[] = ['trivial', 'default', 'deep', 'dreaming'];

export function parseLocalArgs(args: string[]): LocalOpts {
  let model: string | undefined;
  let tier: ModelTierName | undefined;
  let dataset = 'evals/local';
  let concurrency = 3;

  for (let i = 0; i < args.length; i++) {
    const arg = args[i] ?? '';
    if (arg === '--model' || arg === '-m') {
      model = args[++i] ?? '';
    } else if (arg === '--dataset' || arg === '-d') {
      dataset = args[++i] ?? dataset;
    } else if (arg === '--concurrency' || arg === '-c') {
      const n = Number(args[++i]);
      if (!Number.isInteger(n) || n < 1)
        throw new EthosError({
          code: 'INVALID_INPUT',
          cause: '--concurrency must be a positive integer',
          action: 'Pass a positive integer, e.g. --concurrency 4.',
        });
      concurrency = n;
    } else if (arg === '--tier') {
      const raw = args[++i];
      const value = TIERS.find((t) => t === raw);
      if (!value)
        throw new EthosError({
          code: 'INVALID_INPUT',
          cause: `--tier must be one of ${TIERS.join(', ')}`,
          action: 'Pass --tier deep to run every task on the deep model.',
        });
      tier = value;
    }
  }

  return { model, dataset, concurrency, ...(tier ? { tier } : {}) };
}

/**
 * Read the assistant rows the runner wrote: per-task scores for the category
 * report, and score / escalations / summed cost for the escalation report.
 */
export function parseScoredRecords(src: string): {
  results: Array<{ id: string; score: number }>;
  escalationRecords: EscalationRecord[];
} {
  const results: Array<{ id: string; score: number }> = [];
  const escalationRecords: EscalationRecord[] = [];
  for (const line of src.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const rec: unknown = JSON.parse(trimmed);
    if (typeof rec !== 'object' || rec === null) continue;
    if (!('role' in rec) || rec.role !== 'assistant') continue;
    if (!('task_id' in rec) || typeof rec.task_id !== 'string') continue;
    const score = 'score' in rec && typeof rec.score === 'number' ? rec.score : 0;
    const escalations =
      'escalations' in rec && typeof rec.escalations === 'number' ? rec.escalations : 0;
    const usage = 'usage' in rec ? rec.usage : null;
    const costUsd =
      typeof usage === 'object' &&
      usage !== null &&
      'estimated_cost_usd' in usage &&
      typeof usage.estimated_cost_usd === 'number'
        ? usage.estimated_cost_usd
        : 0;
    results.push({ id: rec.task_id, score });
    escalationRecords.push({ escalations, score, costUsd });
  }
  return { results, escalationRecords };
}

export const pct = (rate: number | null): string =>
  rate === null ? 'n/a' : `${Math.round(rate * 100)}%`;

export function printEscalation(s: EscalationSummary, tier?: ModelTierName): void {
  console.log(
    `\n${c.bold}Tier escalation${c.reset} ${c.dim}(think_deeper${tier ? ` · all tasks forced to ${tier}` : ''})${c.reset}`,
  );
  console.log(
    `  escalated ${s.escalatedTasks}/${s.tasks} tasks (${pct(s.escalationRate)})  ${c.dim}·${c.reset}  ${s.escalations} escalations`,
  );
  console.log(
    `  pass rate: escalated ${pct(s.passRateEscalated)}  ${c.dim}·${c.reset}  not escalated ${pct(s.passRateNot)}`,
  );
  console.log(
    `  cost per passing task: ${s.costPerPassUsd === null ? 'n/a' : `$${s.costPerPassUsd.toFixed(4)}`}`,
  );
  console.log(
    `  ${c.dim}compare arms: run once as is and once with --tier deep, then diff passed and costPerPassUsd${c.reset}`,
  );
}
