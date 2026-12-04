// Zod narrowing at the Vercel boundary (plan 08 §Global constraints: never cast an SDK
// response). Shapes are the pinned SDK's (`@vercel/sandbox@4.0.0`, dist/sandbox.d.ts
// `Sandbox.list` item :507-621, `Snapshot` getters dist/snapshot.d.ts:41-69). A response
// that does not match is refused as `unknown`, never trusted.

import { narrowFor } from '@ethosagent/execution-sandbox';
import { z } from 'zod';

/** The session states (dist/sandbox.d.ts:513). */
export const SessionStatusSchema = z.enum([
  'pending',
  'running',
  'stopping',
  'stopped',
  'failed',
  'aborted',
  'snapshotting',
]);
export type VercelStatus = z.infer<typeof SessionStatusSchema>;

/** One sandbox: a `Sandbox.list` item, or the facade's plain copy of a `Sandbox.get` result. */
export const SandboxInfoSchema = z.object({
  name: z.string().min(1),
  status: SessionStatusSchema,
  tags: z.record(z.string(), z.string()).optional(),
  /** Epoch ms. */
  createdAt: z.number(),
  /** Epoch ms of the running session's deadline (`Sandbox.expiresAt`, dist/sandbox.d.ts:440). */
  expiresAt: z.number().optional(),
  currentSnapshotId: z.string().min(1).optional(),
});
export type VercelSandboxInfo = z.infer<typeof SandboxInfoSchema>;

/** What a stop reports: the snapshot that now holds the filesystem, if any. */
export const StopResultSchema = z.object({ snapshotId: z.string().min(1).optional() });

export const SnapshotResultSchema = z.object({
  snapshotId: z.string().min(1),
  /** Epoch ms; absent when the snapshot never expires. */
  expiresAt: z.number().optional(),
});

/**
 * What an SDK failure carries. `APIError` (dist/api-client/api-error.d.ts:9) sets no `name`
 * (it is `Error`): the HTTP status is `response.status` and the machine code is
 * `json.error.code`. `StreamError` (:22) sets `name` and `code`.
 */
export const ErrorShapeSchema = z.object({
  name: z.string(),
  message: z.string(),
  response: z.object({ status: z.number() }).optional(),
  json: z.unknown().optional(),
  code: z.string().optional(),
});

export const ApiErrorCodeSchema = z.object({ error: z.object({ code: z.string() }) });

export const narrow = narrowFor('Vercel');
