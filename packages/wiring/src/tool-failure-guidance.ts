// How the model treats tool failures (plan actionable-failures §4.5). Fixed text, registered for
// every personality in compose-tools.ts, so it cannot vary per turn and the cached prefix stays
// byte-identical (packages/core/src/__tests__/prompt-prefix-stability.test.ts; the text and its
// stability are pinned by `__tests__/tool-failure-guidance.test.ts`). The `[ethos remedy ...]` block
// it refers to is rendered by core (packages/core/src/agent-loop/tool-remedy.ts).
//
// Nothing here forces a model to comply (plan K1): it makes the right answer explicit.

import type { ContextInjector, InjectionResult, PromptContext } from '@ethosagent/types';

export const TOOL_FAILURE_GUIDANCE = [
  '## When a tool fails',
  'If a tool result ends with an `[ethos remedy ...]` block, tell the user its Fix line word for word and say where it runs (the Where line). Do not add other causes.',
  'If a tool fails because Ethos, its runtime or its sandbox could not do the work (for example "could not start" or "not available") and the result has no remedy block, say the cause is not known yet. Call `diagnose` if you have it. Do not guess about the host\'s configuration, and do not ask the user to run commands in their own terminal to debug Ethos.',
  "A tool's own input error (invalid arguments, a missing file) is an ordinary tool error: fix the call or report it as it reads.",
  "A non-zero exit from a command you ran is that command's own result, not a runtime failure.",
].join('\n');

export function toolFailureGuidanceInjector(): ContextInjector {
  return {
    id: 'tool-failure-guidance',
    priority: 30,
    shouldInject: (_ctx: PromptContext) => true,
    async inject(_ctx: PromptContext): Promise<InjectionResult | null> {
      return { content: TOOL_FAILURE_GUIDANCE };
    },
  };
}
