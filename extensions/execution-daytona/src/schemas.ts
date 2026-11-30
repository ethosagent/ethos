// Zod narrowing at the Daytona boundary (plan 08 §Global constraints: never cast an SDK
// response). Shapes are the v0 client's own (`@daytona/sdk@2.0.0`, `dist/cjs/v0/Sandbox.d.ts`:
// `Sandbox` fields `id`, `state`, `target`, `labels`, `createdAt`, `sandboxClass`; `ExecuteResponse`
// in `dist/cjs/v0/types/ExecuteResponse.d.ts`). A response that does not match is refused as
// `unknown`, never trusted.

import { narrowFor } from '@ethosagent/execution-sandbox';
import { z } from 'zod';

/** What the facade reports about one sandbox (built from the SDK's `Sandbox` fields). */
export const SandboxInfoSchema = z.object({
  id: z.string().min(1),
  /** `SandboxState` (`@daytona/api-client` sandbox-state.d.ts); absent until the API reported it. */
  state: z.string().min(1).optional(),
  /** The region (`target`) the box runs in. */
  target: z.string().min(1).optional(),
  labels: z.record(z.string(), z.string()).optional(),
  /** RFC 3339. */
  createdAt: z.string().min(1).optional(),
  /** `linux-vm` (can pause) or `container` (`SandboxClass`, sandbox-class.d.ts). */
  sandboxClass: z.string().min(1).optional(),
});
export type DaytonaSandboxInfo = z.infer<typeof SandboxInfoSchema>;

/** `ExecuteResponse`: `result` is the command's output, `exitCode` its status. */
export const ExecResultSchema = z.object({
  exitCode: z.number().int(),
  result: z.string().optional(),
});

/** What every SDK error carries: `name` is the class name, `statusCode`/`code` come from the wire. */
export const ErrorShapeSchema = z.object({
  name: z.string(),
  message: z.string(),
  statusCode: z.number().optional(),
  code: z.string().optional(),
});

export const narrow = narrowFor('Daytona');
