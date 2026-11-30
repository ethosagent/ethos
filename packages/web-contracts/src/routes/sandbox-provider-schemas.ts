// Wire shapes shared by `execution.sandboxProviders` (./backup-execution) and `sandboxes.health`
// (./sandboxes): a provider's capabilities, its startup probe (plan 08 S13), a plugin's declared
// Settings fields (Task 3.4) and compute rate (Task 3.6). Each mirrors a packages/types or
// @ethosagent/execution-sandbox type; apps/web-api assigns the source type to the schema, so a
// field added there fails the build until it is listed here.

import { z } from 'zod';

export const SandboxCapabilitiesSchema = z.object({
  provider: z.string(),
  hibernate: z.enum(['none', 'filesystem', 'memory']),
  resumeIdentity: z.enum(['same', 'new']),
  snapshotTtlMs: z.number().nullable(),
  snapshot: z.boolean(),
  egress: z.enum(['none', 'onoff', 'cidr', 'domain', 'cidr+domain']),
  egressLive: z.boolean(),
  stdin: z.boolean(),
  ports: z.enum(['none', 'tunnel', 'public-url']),
  fork: z.boolean(),
  gpu: z.boolean(),
  /** A list of region ids, or `unpinnable` (a pin is refused) or `operator` (self-hosted). */
  regions: z.union([z.array(z.string()), z.enum(['unpinnable', 'operator'])]),
  selfHosted: z.boolean(),
  maxSessionMs: z.number().nullable(),
  idleBackstop: z.enum(['pause', 'stop', 'terminate', 'none']),
  credentialProxy: z.boolean(),
  egressDeny: z.enum(['none', 'cidr', 'domain', 'cidr+domain']).optional(),
});

/** `ProviderProbeResult` (@ethosagent/execution-sandbox). */
export const SandboxProbeSchema = z.object({
  provider: z.string(),
  version: z.string(),
  ranAt: z.number(),
  status: z.enum(['passed', 'downgraded', 'failed']),
  findings: z.array(
    z.object({
      capability: z.enum(['hibernate', 'egress', 'stdin']),
      declared: z.union([z.string(), z.boolean()]),
      effective: z.union([z.string(), z.boolean()]),
      reason: z.string(),
    }),
  ),
  failure: z.object({ step: z.string(), error: z.string() }).optional(),
});

/** `SandboxProviderSettingField` (packages/types). */
export const SandboxSettingFieldSchema = z.object({
  key: z.string(),
  label: z.string(),
  kind: z.enum(['string', 'number', 'boolean', 'select', 'secret']),
  options: z.array(z.string()).optional(),
  min: z.number().optional(),
  max: z.number().optional(),
  help: z.string().optional(),
});

/** `SandboxProviderPricing` (packages/types). */
export const SandboxPricingSchema = z.object({
  vcpuSecondUsd: z.number(),
  gibSecondUsd: z.number(),
  source: z.string(),
  asOf: z.string(),
});

export type SandboxSettingField = z.infer<typeof SandboxSettingFieldSchema>;
