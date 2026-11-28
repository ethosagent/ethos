import { compactSession, type ManualCompactionResult } from './manual-compact';
import { historyLimitFor } from './small-window';
import type { LoopDeps } from './turn-context';
import { withSessionKeyScope } from './usage-charges';

/**
 * `AgentLoop.compact` body — manual `/compact` outside a turn (delegates to
 * `compactSession`; the wired summarizer, if any, comes from `llmHandle`).
 */
export async function compactForLoop(
  d: LoopDeps,
  sessionKey: string,
  opts: { instructions?: string; personalityId?: string },
): Promise<ManualCompactionResult> {
  const summarizer = d.llmHandle?.summarize;
  const deps: Parameters<typeof compactSession>[0] = {
    session: d.session,
    personalities: d.personalities,
    historyLimit: d.historyLimit,
    historyLimitFor: historyLimitFor(d), // the personality's own (small-window.ts)
    minTailUserMessages: d.compaction?.minTailUserMessages,
    ...(summarizer ? { summarizer } : {}),
    ...(d.observability ? { observability: d.observability } : {}),
  };
  const run = () => compactSession(deps, sessionKey, opts);
  if (!d.usage) return run(); // §5.2 — else a metered summarizer bills this session, uncharged
  return withSessionKeyScope(d.session, sessionKey, d.platform, run);
}
