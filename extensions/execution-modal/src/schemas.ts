// Zod narrowing at the Modal boundary (plan 08 §Global constraints: never cast an SDK
// response). Shapes are the pinned SDK's (`modal@0.11.1` dist/index.d.ts: `Image.imageId`
// :8744, `Sandbox.getTags` :10433, `Sandbox.poll` :10628). A response that does not match is
// refused as `unknown`, never trusted.

import { narrowFor } from '@ethosagent/execution-sandbox';
import { z } from 'zod';

/** What `snapshotFilesystem` returns once reduced to data (`Image.imageId`). */
export const ImageRefSchema = z.object({ imageId: z.string().min(1) });

/** `Sandbox.getTags()` (d.ts:10433). */
export const TagsSchema = z.record(z.string(), z.string());

/** A listed box: its id and the tags the server holds for it. */
export const ListedSandboxSchema = z.object({
  sandboxId: z.string().min(1),
  tags: TagsSchema,
});

/** `Sandbox.poll()`: `null` while running, else the exit code (d.ts:10628). */
export const PollSchema = z.number().nullable();

/**
 * What every SDK error carries: a class `name` (`NotFoundError`, ... d.ts:10950-11018) and, for
 * a raw gRPC `ClientError`, a numeric `code` (dist/index.js:68885 compares it to `Status.*`).
 */
export const ErrorShapeSchema = z.object({
  name: z.string(),
  message: z.string(),
  code: z.number().optional(),
});

export const narrow = narrowFor('Modal');
