// Zod narrowing at the E2B boundary (plan 08 §Global constraints: never cast an
// SDK response). Shapes are the pinned SDK's (`e2b@2.64.0` dist/index.d.ts:
// `SandboxInfo` :10501, `SandboxState` :10385, `SnapshotInfo` :10464). A
// response that does not match is refused as `unknown`, never trusted.

import { SandboxProviderError } from '@ethosagent/types';
import { z } from 'zod';

export const SandboxInfoSchema = z.object({
  sandboxId: z.string().min(1),
  metadata: z.record(z.string(), z.string()),
  state: z.enum(['running', 'paused']),
  startedAt: z.coerce.date(),
});
export type E2BSandboxInfo = z.infer<typeof SandboxInfoSchema>;

export const SnapshotInfoSchema = z.object({ snapshotId: z.string().min(1) });

/** What every SDK error carries: the SDK sets `name` per class (dist/index.mjs:97-362). */
export const ErrorShapeSchema = z.object({
  name: z.string(),
  message: z.string(),
  statusCode: z.number().optional(),
});

export function narrow<T>(schema: z.ZodType<T>, value: unknown, what: string): T {
  const r = schema.safeParse(value);
  if (r.success) return r.data;
  throw new SandboxProviderError('unknown', false, `E2B returned an unexpected ${what}`);
}
