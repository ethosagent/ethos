import { z } from 'zod';
import {
  type CheckerContext,
  type CheckerResult,
  type CheckerSpec,
  failResult,
  passResult,
} from './types';

const ToolRunSchema = z
  .object({
    expected: z.string(),
    expectation: z.enum(['called', 'not_called']),
    requireOk: z.boolean().optional(),
  })
  .strict();

export function runToolChecker(spec: CheckerSpec, ctx: CheckerContext): Promise<CheckerResult> {
  const raw = spec.run ?? '';
  let parsed: z.infer<typeof ToolRunSchema>;
  try {
    const json: unknown = JSON.parse(raw);
    const out = ToolRunSchema.safeParse(json);
    if (!out.success) {
      return Promise.resolve(failResult(`invalid tool checker run: ${out.error.message}`));
    }
    parsed = out.data;
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return Promise.resolve(failResult(`invalid tool checker JSON: ${message}`));
  }

  const name = parsed.expected.trim();
  const matching = ctx.toolCalls.filter((c) => c.name === name);
  const called = matching.length > 0;
  const wantCalled = parsed.expectation === 'called';

  if (!wantCalled) {
    if (called) {
      return Promise.resolve(failResult(`tool ${name} was called but must not be`));
    }
    return Promise.resolve(passResult(1, `tool ${name} not called`));
  }

  if (!called) {
    return Promise.resolve(failResult(`tool ${name} was not called`));
  }

  if (parsed.requireOk === true && !matching.some((c) => c.ok)) {
    return Promise.resolve(failResult(`tool ${name} was called but none succeeded`));
  }

  return Promise.resolve(passResult(1, `tool ${name} called`));
}
