import { oc } from '@orpc/contract';
import { z } from 'zod';
import {
  SandboxCapabilitiesSchema,
  SandboxPricingSchema,
  SandboxProbeSchema,
} from './sandbox-provider-schemas';

// ---------------------------------------------------------------------------
// Sandboxes (plan 08-sandbox-providers Task 1.5.4, S17): the web twin of
// `ethos sandbox ls | show | hibernate | destroy | reap --dry-run`, the doctor
// sandbox section, the activity feed and a read-only peek. Every handler is one
// call into `apps/web-api/src/services/sandboxes.service.ts`, which calls the
// same functions the CLI does (packages/wiring/src/sandbox-admin.ts), so both
// surfaces print the same numbers and apply the same refusals.
//
// Auth posture: the `sandboxes` namespace is deliberately ABSENT from
// `dual-auth.ts`'s `SCOPE_MAP` (like `execution`, `backup`, `goals`), so a
// Bearer API key is refused for every method and for the SSE stream
// `/sse/sandboxes/:key/activity`; only the signed-in web operator reaches it.
//
// The activity frame mirrors `SandboxActivityEvent`
// (extensions/execution-sandbox/src/activity-feed.ts). web-contracts cannot
// import that package, so `SandboxActivityKinds` mirrors
// `SANDBOX_ACTIVITY_KINDS`; apps/web-api/src/__tests__/services/sandbox-contract-parity.test.ts
// pins the two lists equal.
// ---------------------------------------------------------------------------

export const SandboxActivityKinds = [
  'created',
  'restored',
  'hibernated',
  'destroyed',
  'lost',
  'seed',
  'exec-start',
  'exec-chunk',
  'exec-end',
] as const;

const stamp = { seq: z.number().int(), ts: z.number(), key: z.string() };

/** One SSE frame of `/sse/sandboxes/:key/activity` (the `id:` line is `seq`). */
export const SandboxActivityEventSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('created'), ...stamp }),
  z.object({ kind: z.literal('restored'), mode: z.enum(['filesystem', 'memory']), ...stamp }),
  z.object({
    kind: z.literal('hibernated'),
    performed: z.enum(['filesystem', 'memory']),
    reason: z.string(),
    ...stamp,
  }),
  z.object({ kind: z.literal('destroyed'), reason: z.string(), ...stamp }),
  z.object({ kind: z.literal('lost'), reason: z.string(), ...stamp }),
  z.object({ kind: z.literal('seed'), step: z.string(), ok: z.boolean(), ...stamp }),
  z.object({
    kind: z.literal('exec-start'),
    command: z.string(),
    workspaceKey: z.string(),
    ...stamp,
  }),
  z.object({
    kind: z.literal('exec-chunk'),
    /** The `seq` of this exec's `exec-start`: group output under it. */
    exec: z.number().int(),
    stream: z.enum(['stdout', 'stderr']),
    data: z.string(),
    ...stamp,
  }),
  z.object({
    kind: z.literal('exec-end'),
    exec: z.number().int(),
    code: z.number().int(),
    durationMs: z.number(),
    ...stamp,
  }),
]);
export type SandboxActivityEvent = z.infer<typeof SandboxActivityEventSchema>;

const SandboxStateSchema = z.enum([
  'creating',
  'running',
  'hibernating',
  'hibernated',
  'restoring',
  'destroying',
  'destroyed',
  'lost',
  'error',
]);

/** One `ethos sandbox ls` row. */
const SandboxListEntrySchema = z.object({
  key: z.string(),
  provider: z.string(),
  state: z.string(),
  region: z.string().nullable(),
  providerSandboxId: z.string().nullable(),
  /** Null when the row's provider is not registered in the serving process. */
  activeMinutes: z.number().nullable(),
  wallMinutes: z.number(),
  costUsd: z.number().nullable(),
});
export type SandboxListEntry = z.infer<typeof SandboxListEntrySchema>;

const SandboxMetricsSchema = z.object({
  provider: z.string(),
  workspaces: z.number(),
  restores: z.number(),
  restoreP50Ms: z.number().nullable(),
  restoreP95Ms: z.number().nullable(),
  pauseRefusals: z.number(),
  downgrades: z.number(),
  seedSnapshots: z.number(),
});

const SandboxesListOutput = z.object({
  /** False when this process borrowed no sandbox runtime (no agent loop yet): the lists are empty. */
  live: z.boolean(),
  workspaces: z.array(SandboxListEntrySchema),
  providers: z.array(SandboxMetricsSchema),
});

/** `ethos sandbox show --json`: the ledger row, the list numbers, kind and last activity. */
const SandboxWorkspaceDetailSchema = SandboxListEntrySchema.extend({
  workspaceKey: z.string(),
  state: SandboxStateSchema,
  snapshotRef: z.string().nullable(),
  snapshotMode: z.enum(['filesystem', 'memory']).nullable(),
  snapshotExpiresAt: z.number().nullable(),
  holder: z.string().nullable(),
  holderHeartbeatAt: z.number().nullable(),
  template: z.string(),
  cpu: z.number(),
  memoryMb: z.number(),
  createdAt: z.number(),
  lastExecAt: z.number().nullable(),
  secretEpoch: z.number(),
  retainUntil: z.number().nullable(),
  pinned: z.boolean(),
  workloadKind: z.enum(['goals', 'chat', 'jobs', 'evals']).nullable(),
  lastActivityAt: z.number().nullable(),
  lastActivityKind: z.string().nullable(),
  /** The credential proxy (plan 08 Wave 4): binding names and hosts only, never a value. */
  credentialProxy: z.string().nullable(),
});
export type SandboxWorkspaceDetail = z.infer<typeof SandboxWorkspaceDetailSchema>;

/** A refusal shared with the CLI (`SandboxAdminRefusal`, sandbox-admin.ts); `message` is its cause. */
const SandboxRefusalSchema = z.object({
  ok: z.literal(false),
  reason: z.enum([
    'not-found',
    'provider-not-registered',
    'confirm-required',
    'goal-running',
    'not-hibernated',
    'destroy-failed',
  ]),
  message: z.string(),
});

const KeyInput = z.object({ key: z.string().min(1).max(256) });

const SandboxesGetOutput = z.union([
  z.object({
    ok: z.literal(true),
    workspace: SandboxWorkspaceDetailSchema,
    /** The box's workspace root (`SANDBOX_WORKSPACE_ROOT`): where the file browser starts. */
    root: z.string(),
  }),
  SandboxRefusalSchema,
]);

const SandboxesHibernateOutput = z.union([
  z.object({ ok: z.literal(true), key: z.string(), state: z.literal('hibernated') }),
  SandboxRefusalSchema,
]);

/** `confirm: true` is the CLI's `--yes`; `force` its `--force` (a running goal's workspace). */
const SandboxesDestroyInput = z.object({
  key: z.string().min(1).max(256),
  confirm: z.literal(true),
  force: z.boolean().optional(),
});
const SandboxesDestroyOutput = z.union([
  z.object({ ok: z.literal(true), key: z.string(), state: z.literal('destroyed') }),
  SandboxRefusalSchema,
]);

const SandboxesActivityTailInput = z.object({
  key: z.string().min(1).max(256),
  /** Defaults to 200; at most the feed's 5000-line ceiling. */
  n: z.number().int().min(1).max(5000).optional(),
});
const SandboxesActivityTailOutput = z.object({ events: z.array(SandboxActivityEventSchema) });

const SandboxReapPlanSchema = z.object({
  provider: z.string(),
  destroyOrphans: z.array(z.string()),
  markLost: z.array(z.string()),
  hibernateStale: z.array(z.string()),
  destroyRetained: z.array(z.string()),
  deleteSeedSnapshots: z.number(),
});
const SandboxesReapDryRunOutput = z.object({
  dryRun: z.literal(true),
  providers: z.array(SandboxReapPlanSchema),
});

/** The doctor sandbox section (`SandboxDoctorReport`). */
const SandboxesHealthOutput = z.object({
  live: z.boolean(),
  shown: z.boolean(),
  devProviderActive: z.boolean(),
  providers: z.array(
    z.object({
      name: z.string(),
      registered: z.boolean(),
      available: z.boolean().nullable(),
      credentials: z.string(),
      region: z.string(),
      metrics: SandboxMetricsSchema.optional(),
      snapshotsNeverExpire: z.boolean().optional(),
      /** Operator warnings (`providerHealthNotes`, packages/wiring): unenforced egress, not offered, not live-verified. */
      notes: z.array(z.string()).optional(),
      /** Plan 08 Wave 3, the same rows `ethos doctor` prints: source, trust, declared vs effective. */
      source: z.enum(['builtin', 'dev', 'plugin']).optional(),
      trusted: z.boolean().optional(),
      declared: SandboxCapabilitiesSchema.optional(),
      effective: SandboxCapabilitiesSchema.optional(),
      /** The stored startup probe; `pending` when it applies and has not run yet. */
      probe: z.union([SandboxProbeSchema, z.literal('pending')]).optional(),
      /** A plugin provider's rate: its own declaration, or `unknown` ($0). */
      pricing: z
        .discriminatedUnion('basis', [
          z.object({ basis: z.literal('plugin-declared'), rate: SandboxPricingSchema }),
          z.object({ basis: z.literal('unknown') }),
        ])
        .optional(),
    }),
  ),
  rowsByState: z.record(z.string(), z.number()),
  orphans: z.number().nullable(),
  lostGoals: z.number(),
});

/**
 * A read-only peek with `sandbox_inspect`'s fixed templates and caps
 * (extensions/tools-sandbox/src/argv.ts): `ls`, `cat`, `tail`, `git status|diff|log`.
 * No op writes. `wake` restores a hibernated workspace for the read; it is never implied.
 */
const SandboxesInspectInput = z.object({
  key: z.string().min(1).max(256),
  op: z.enum(['ls', 'cat', 'tail', 'git']),
  path: z.string().max(4096).optional(),
  lines: z.number().int().optional(),
  git: z.enum(['status', 'diff', 'log']).optional(),
  stat: z.boolean().optional(),
  wake: z.boolean().optional(),
  maxBytes: z.number().int().optional(),
});
/** All text is the workspace's own content: untrusted, render as plain text. */
const SandboxesInspectOutput = z.discriminatedUnion('status', [
  z.object({
    status: z.literal('ok'),
    text: z.string(),
    code: z.number().int().optional(),
    truncated: z.boolean(),
  }),
  z.object({ status: z.literal('asleep'), text: z.string() }),
  z.object({ status: z.literal('not-found') }),
  z.object({ status: z.literal('refused'), reason: z.string() }),
  z.object({ status: z.literal('invalid'), field: z.string(), error: z.string() }),
]);
export type SandboxInspectResult = z.infer<typeof SandboxesInspectOutput>;

/** Each procedure's output, for the web-api service's return types. */
export interface SandboxesOutputs {
  list: z.infer<typeof SandboxesListOutput>;
  get: z.infer<typeof SandboxesGetOutput>;
  activityTail: z.infer<typeof SandboxesActivityTailOutput>;
  inspect: z.infer<typeof SandboxesInspectOutput>;
  hibernate: z.infer<typeof SandboxesHibernateOutput>;
  destroy: z.infer<typeof SandboxesDestroyOutput>;
  reapDryRun: z.infer<typeof SandboxesReapDryRunOutput>;
  health: z.infer<typeof SandboxesHealthOutput>;
}

/** @experimental */
export const sandboxes = {
  list: oc.output(SandboxesListOutput),
  get: oc.input(KeyInput).output(SandboxesGetOutput),
  activityTail: oc.input(SandboxesActivityTailInput).output(SandboxesActivityTailOutput),
  inspect: oc.input(SandboxesInspectInput).output(SandboxesInspectOutput),
  hibernate: oc.input(KeyInput).output(SandboxesHibernateOutput),
  destroy: oc.input(SandboxesDestroyInput).output(SandboxesDestroyOutput),
  reapDryRun: oc.output(SandboxesReapDryRunOutput),
  health: oc.output(SandboxesHealthOutput),
};
