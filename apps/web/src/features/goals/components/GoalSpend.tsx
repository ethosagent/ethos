import { sandboxSpendFromEvents } from '../lib/sandbox-spend';

interface GoalSpendProps {
  /** `Goal.costUsd`: LLM spend only. */
  costUsd: number | null | undefined;
  events: ReadonlyArray<{ eventType: string; payload: unknown }>;
}

/** The goal footer's cost: "$0.40", or "LLM $0.40 · compute $0.15" once the sandbox spent. */
export function GoalSpend({ costUsd, events }: GoalSpendProps) {
  const llm = `$${(costUsd ?? 0).toFixed(2)}`;
  const sandbox = sandboxSpendFromEvents(events);
  if (!sandbox) return <span>{llm}</span>;
  return <span>{`LLM ${llm} · compute $${sandbox.costUsd.toFixed(2)}`}</span>;
}
