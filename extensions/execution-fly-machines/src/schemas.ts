// Zod narrowing at the Fly Machines REST boundary (plan 08 §Global constraints: never cast a
// response). Shapes are the OpenAPI spec's (https://docs.fly.io/api/machines/openapi.json:
// `Machine`, `Volume`, `LeaseResponse`, `ExecResponse`, `ErrorResponse`), narrowed to the
// fields this adapter reads. A response that does not match is refused as `unknown`.

import { narrowFor } from '@ethosagent/execution-sandbox';
import { z } from 'zod';

export const MachineSchema = z.object({
  id: z.string().min(1),
  name: z.string().optional(),
  state: z.string().min(1),
  region: z.string().optional(),
  instance_id: z.string().optional(),
  created_at: z.string().optional(),
  config: z
    .object({
      metadata: z.record(z.string(), z.string()).nullish(),
      guest: z.object({ memory_mb: z.number().optional() }).nullish(),
      mounts: z.array(z.object({ volume: z.string() })).nullish(),
    })
    .nullish(),
});
export type FlyMachine = z.infer<typeof MachineSchema>;

export const VolumeSchema = z.object({
  id: z.string().min(1),
  name: z.string().optional(),
  region: z.string().optional(),
  attached_machine_id: z.string().nullish(),
});
export type FlyVolume = z.infer<typeof VolumeSchema>;

export const LeaseResponseSchema = z.object({ data: z.object({ nonce: z.string().min(1) }) });

export const ExecResponseSchema = z.object({
  stdout: z.string().default(''),
  stderr: z.string().default(''),
  exit_code: z.number().int().default(0),
  exit_signal: z.number().int().default(0),
});

/** `ErrorResponse` (`error`, `status`) and `LeaseErrorResponse` (`message`, `status`). */
export const ErrorBodySchema = z.object({
  error: z.string().optional(),
  message: z.string().optional(),
  status: z.unknown().optional(),
});

export const narrow = narrowFor('Fly Machines');
