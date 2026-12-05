import { JOB_STEER_MAX_CHARS } from '@ethosagent/types';
import { oc } from '@orpc/contract';
import { z } from 'zod';
import {
  ApprovalTierSchema,
  BackgroundJobDetailSchema,
  BackgroundJobEventSchema,
  BackgroundJobSummarySchema,
  CreatorSpecSchema,
  DigestLatestSchema,
  EvidenceRowSchema,
  GoalAttemptSchema,
  GoalCheckDraftSchema,
  GoalCheckLockSchema,
  GoalEventSchema,
  GoalEvidencePruneInputSchema,
  GoalEvidencePruneOutputSchema,
  GoalSchema,
  GoalStatusSchema,
  GoalVerifierModeSchema,
  GoalVerifierStatusSchema,
  VerdictSchema,
  VerifierMetricsSchema,
  VerifierSpecSchema,
} from '../schemas';

// ---------------------------------------------------------------------------
// Dashboards — widget templates from plugins + dashboard/panel CRUD
// ---------------------------------------------------------------------------

const WidgetTemplateSchema = z.object({
  id: z.string(),
  pluginId: z.string(),
  title: z.string(),
  description: z.string().optional(),
  queryType: z.enum(['sql', 'prompt']),
  dataSource: z.string().optional(),
  sql: z.string().optional(),
  prompt: z.string().optional(),
  outputType: z.enum(['table', 'html', 'image', 'text']).optional(),
  defaultCron: z.string().optional(),
});

const DashboardsListWidgetTemplatesOutput = z.object({
  templates: z.array(WidgetTemplateSchema),
});

const ParamDefSchema = z.object({
  key: z.string(),
  label: z.string(),
  type: z.enum(['select', 'options', 'date-range']),
  options: z.array(z.string()).optional(),
  default: z.string(),
});

const EmitRuleSchema = z.object({
  on: z.enum(['rowClick']),
  param: z.string(),
  column: z.string(),
  default: z.string(),
});

// Dashboard schemas
const DashboardSchema = z.object({
  id: z.string(),
  userId: z.string(),
  personalityId: z.string(),
  title: z.string(),
  description: z.string().nullable(),
  cronSchedule: z.string().nullable(),
  paramsSchema: z.array(ParamDefSchema),
  paramsCurrent: z.record(z.string(), z.string()),
  createdAt: z.number(),
  updatedAt: z.number(),
});

const DashboardPanelSchema = z.object({
  id: z.string(),
  dashboardId: z.string(),
  queryType: z.enum(['static', 'prompt', 'sql', 'header']),
  blockType: z.enum(['html', 'image', 'pdf', 'text', 'table']),
  content: z.string(),
  metadata: z.record(z.string(), z.unknown()).nullable(),
  title: z.string().nullable(),
  prompt: z.string().nullable(),
  sqlQuery: z.string().nullable(),
  pluginId: z.string().nullable(),
  dataSourceId: z.string().nullable(),
  renderHint: z.string().nullable(),
  cronSchedule: z.string().nullable(),
  htmlTemplate: z.string().nullable(),
  emitConfig: z.array(EmitRuleSchema).nullable(),
  dependsOn: z.array(z.string()).nullable(),
  paramDefaults: z.record(z.string(), z.string()),
  lastRunAt: z.number().nullable(),
  lastError: z.string().nullable(),
  sourceConversationId: z.string().nullable(),
  sourceMessageSeq: z.number().nullable(),
  col: z.number(),
  row: z.number(),
  w: z.number(),
  h: z.number(),
  createdAt: z.number(),
  updatedAt: z.number(),
});

// Input schemas
const DashboardsCreateInput = z.object({
  title: z.string().min(1),
  personalityId: z.string().min(1),
  description: z.string().optional(),
});

const DashboardsGetInput = z.object({ id: z.string().min(1) });
const DashboardsUpdateInput = z.object({
  id: z.string().min(1),
  title: z.string().optional(),
  description: z.string().optional(),
  cronSchedule: z.string().nullable().optional(),
  paramsSchema: z.array(ParamDefSchema).optional(),
});
const DashboardsDeleteInput = z.object({ id: z.string().min(1) });

const DashboardsAddPanelInput = z.object({
  dashboardId: z.string().nullable(),
  newDashboardTitle: z.string().optional(),
  personalityId: z.string().optional(),
  paramsSchema: z.array(ParamDefSchema).optional(),
  panel: z.object({
    queryType: z.enum(['static', 'prompt', 'sql', 'header']),
    blockType: z.enum(['html', 'image', 'pdf', 'text', 'table']),
    content: z.string(),
    metadata: z.record(z.string(), z.unknown()).optional(),
    title: z.string().optional(),
    prompt: z.string().optional(),
    sqlQuery: z.string().optional(),
    pluginId: z.string().optional(),
    dataSourceId: z.string().optional(),
    htmlTemplate: z.string().optional(),
    renderHint: z.string().optional(),
    cronSchedule: z.string().optional(),
    sourceConversationId: z.string().optional(),
    sourceMessageSeq: z.number().optional(),
  }),
});

const DashboardsUpdatePanelInput = z.object({
  panelId: z.string().min(1),
  title: z.string().optional(),
  cronSchedule: z.string().nullable().optional(),
  queryType: z.enum(['static', 'prompt', 'sql', 'header']).optional(),
  prompt: z.string().nullable().optional(),
  sqlQuery: z.string().nullable().optional(),
  pluginId: z.string().nullable().optional(),
  dataSourceId: z.string().nullable().optional(),
  htmlTemplate: z.string().nullable().optional(),
  emitConfig: z.array(EmitRuleSchema).nullable().optional(),
  dependsOn: z.array(z.string()).nullable().optional(),
  paramDefaults: z.record(z.string(), z.string()).optional(),
});

const DashboardsUpdatePanelLayoutInput = z.object({
  panelId: z.string().min(1),
  col: z.number(),
  row: z.number(),
  w: z.number(),
  h: z.number(),
});

const DashboardsDeletePanelInput = z.object({ panelId: z.string().min(1) });

const DashboardsRefreshPanelInput = z.object({ panelId: z.string().min(1) });
const DashboardsRefreshAllInput = z.object({ dashboardId: z.string().min(1) });

const DashboardsUpdateParamsInput = z.object({
  id: z.string().min(1),
  paramsCurrent: z.record(z.string(), z.string()),
});

const DashboardsExportInput = z.object({
  id: z.string().min(1),
});

const DashboardsImportInput = z.object({
  exportJson: z.string(),
  titleOverride: z.string().optional(),
});

/** @experimental */
export const dashboards = {
  create: oc.input(DashboardsCreateInput).output(z.object({ dashboard: DashboardSchema })),
  list: oc.output(z.object({ dashboards: z.array(DashboardSchema) })),
  get: oc.input(DashboardsGetInput).output(
    z.object({
      dashboard: DashboardSchema,
      panels: z.array(DashboardPanelSchema),
    }),
  ),
  update: oc.input(DashboardsUpdateInput).output(z.object({ ok: z.literal(true) })),
  delete: oc.input(DashboardsDeleteInput).output(z.object({ ok: z.literal(true) })),
  addPanel: oc.input(DashboardsAddPanelInput).output(z.object({ panel: DashboardPanelSchema })),
  updatePanel: oc.input(DashboardsUpdatePanelInput).output(z.object({ ok: z.literal(true) })),
  updatePanelLayout: oc
    .input(DashboardsUpdatePanelLayoutInput)
    .output(z.object({ ok: z.literal(true) })),
  deletePanel: oc.input(DashboardsDeletePanelInput).output(z.object({ ok: z.literal(true) })),
  refreshPanel: oc.input(DashboardsRefreshPanelInput).output(z.object({ ok: z.literal(true) })),
  refreshAll: oc.input(DashboardsRefreshAllInput).output(z.object({ ok: z.literal(true) })),
  summarizePrompt: oc
    .input(z.object({ sessionId: z.string().min(1) }))
    .output(z.object({ summary: z.string() })),
  listWidgetTemplates: oc.output(DashboardsListWidgetTemplatesOutput),
  runQuery: oc
    .input(
      z.object({
        pluginId: z.string().min(1),
        sourceId: z.string().min(1),
        sql: z.string().min(1),
      }),
    )
    .output(
      z.object({
        columns: z.array(z.string()),
        rows: z.array(z.record(z.string(), z.unknown())),
      }),
    ),
  updateParams: oc.input(DashboardsUpdateParamsInput).output(z.object({ ok: z.literal(true) })),
  exportDashboard: oc
    .input(DashboardsExportInput)
    .output(z.object({ json: z.string(), panelCount: z.number(), title: z.string() })),
  importDashboard: oc.input(DashboardsImportInput).output(
    z.object({
      dashboardId: z.string(),
      title: z.string(),
      warnings: z.array(z.string()),
    }),
  ),
};

// ---------------------------------------------------------------------------
// Admin — unified status view for channels, providers, and MCP servers
// ---------------------------------------------------------------------------

export const admin = {
  getStatus: oc.output(
    z.object({
      channels: z.array(
        z.object({
          id: z.string(),
          platform: z.string(),
          status: z.enum(['connected', 'disconnected', 'error']),
          webhookUrl: z.string().optional(),
        }),
      ),
      providers: z.array(
        z.object({
          id: z.string(),
          name: z.string(),
          hasKey: z.boolean(),
          healthy: z.boolean().optional(),
          latencyMs: z.number().optional(),
        }),
      ),
      mcpServers: z.array(
        z.object({
          name: z.string(),
          status: z.enum(['connected', 'disconnected', 'error']),
          toolCount: z.number().optional(),
        }),
      ),
      /**
       * The remote execution backend, when this deployment declares one
       * (`execution.ssh.host`). Null when it does not — a fresh install has no
       * remote target and must not be told anything is wrong with it.
       *
       * `resolved: false` is the boot-failure state
       * (plan/phases/remote-execution-routing.md §6): the backend the posture
       * NAMES could not be constructed in this process, so nothing routed to it
       * will run. It is deliberately NOT a reachability answer — resolving a
       * backend opens no connection, and this panel must not spend an ssh
       * round trip on every status poll. Reachability is `execution.probeSsh`.
       */
      executionBackend: z
        .object({
          name: z.literal('ssh'),
          resolved: z.boolean(),
          /** Why resolution failed, verbatim. Null when it did not. */
          error: z.string().nullable(),
        })
        .nullable(),
    }),
  ),
  rotateKey: oc
    .input(
      z.object({
        provider: z.string(),
        key: z.string(),
      }),
    )
    .output(z.object({ ok: z.literal(true) })),
  checkProvider: oc
    .input(
      z.object({
        provider: z.string(),
      }),
    )
    .output(z.object({ ok: z.boolean(), latencyMs: z.number() })),
  testSend: oc
    .input(
      z.object({
        channel: z.string(),
      }),
    )
    .output(z.object({ ok: z.boolean(), error: z.string().optional() })),
  addMcpServer: oc
    .input(
      z.object({
        name: z.string(),
        url: z.string(),
        authType: z.enum(['none', 'bearer', 'oauth']),
      }),
    )
    .output(z.object({ ok: z.literal(true) })),
  removeMcpServer: oc
    .input(
      z.object({
        name: z.string(),
      }),
    )
    .output(z.object({ ok: z.literal(true) })),
};

// ---------------------------------------------------------------------------
// Context — resolve @file / @url inline references (Gap 4)
// ---------------------------------------------------------------------------

export const context = {
  resolve: oc.input(z.object({ refs: z.array(z.string()) })).output(
    z.object({
      resolved: z.array(
        z.object({
          ref: z.string(),
          content: z.string(),
          lang: z.string(),
        }),
      ),
    }),
  ),
};

// ---------------------------------------------------------------------------
// Files — list workspace files for @-mention autocomplete (Gap 4)
// ---------------------------------------------------------------------------

export const files = {
  list: oc.input(z.object({ prefix: z.string().optional() })).output(
    z.object({
      paths: z.array(z.string()),
    }),
  ),
};

// ---------------------------------------------------------------------------
// Slash commands (v3 — plugin-registered dynamic commands)
// ---------------------------------------------------------------------------

const SlashCommandSchema = z.object({
  name: z.string(),
  description: z.string(),
  usage: z.string(),
  pluginId: z.string().optional(),
});

export const slashCommands = {
  list: oc.output(z.object({ commands: z.array(SlashCommandSchema) })),
};

// ---------------------------------------------------------------------------
// Goals
// ---------------------------------------------------------------------------

const GoalGetInput = z.object({ id: z.string().min(1) });
const GoalGetOutput = z.object({
  goal: GoalSchema,
  events: z.array(GoalEventSchema),
  attempts: z.array(GoalAttemptSchema),
  /**
   * The goal's latest question (`askState`, extensions/goal-runner/src/ask.ts): `pending` blocks a
   * new ask, `canAsk` is the server's whole rule. Null when no question was asked.
   */
  ask: z
    .object({
      qid: z.string(),
      question: z.string().optional(),
      answer: z.string().nullable(),
      pending: z.boolean(),
      canAsk: z.boolean(),
    })
    .nullable()
    .optional(),
});

const GoalListInput = z.object({
  status: GoalStatusSchema.optional(),
  limit: z.number().int().min(1).max(100).optional(),
});
const GoalListOutput = z.object({ goals: z.array(GoalSchema) });

const GoalSteerInput = z.object({ id: z.string().min(1), message: z.string().min(1) });
const GoalSteerOutput = z.object({ ok: z.boolean() });

// Ask a running goal a question (`askGoal`, extensions/goal-runner/src/ask.ts).
// `question-pending`: the goal already has an unanswered question (carries its id).
const GoalAskInput = z.object({ id: z.string().min(1), question: z.string().min(1) });
const GoalAskOutput = z.union([
  z.object({ ok: z.literal(true), qid: z.string() }),
  z.object({ ok: z.literal(false), reason: z.literal('goal-not-running') }),
  z.object({ ok: z.literal(false), reason: z.literal('question-pending'), qid: z.string() }),
]);

const GoalCancelInput = z.object({ id: z.string().min(1) });
const GoalCancelOutput = z.object({ ok: z.boolean() });

const GoalResumeInput = z.object({ id: z.string().min(1) });
const GoalResumeOutput = z.object({ ok: z.boolean() });

const GoalCreateInput = z.object({
  personalityId: z.string().min(1),
  goalText: z.string().min(1),
  title: z.string().optional(),
  acceptanceCriteria: z
    .object({
      // `command` runs as the goal personality's `terminal` would when the
      // goal is judged (`createAcceptanceCheckExecutor`, packages/wiring); the
      // server refuses it unless `goals.allowCheckCommands: true`
      // (`GoalsService.create`, apps/web-api/src/services/goals.service.ts).
      checks: z
        .array(z.object({ description: z.string(), command: z.string().optional() }))
        .optional(),
      rubric: z.array(z.object({ description: z.string(), weight: z.number() })).optional(),
      threshold: z.number().optional(),
    })
    .optional(),
  // `false` skips check verification under goals.verifier.mode optional (GoalsService.create).
  verify: z.boolean().optional(),
  // A creator-written spec, validated by checkCreatorSpec server-side before any row is written.
  verifierSpec: CreatorSpecSchema.optional(),
  maxAttempts: z.number().int().min(1).optional(),
  maxCostUsd: z.number().optional(),
  maxToolCallsPerTurn: z.number().int().min(1).optional(),
  maxIdenticalToolCalls: z.number().int().min(1).optional(),
  allowDangerousToolCalls: z.boolean().optional(),
  maxRecoveryAttempts: z.number().int().min(0).optional(),
  deadline: z.string().optional(),
});
const GoalCreateOutput = z.object({ goal: GoalSchema });

const GoalSettingsOutput = z.object({
  allowCheckCommands: z.boolean(),
  // `off` when no verifier is composed: the create form shows its verifier fields only for optional/required.
  verifierMode: GoalVerifierModeSchema,
});

const GoalToolResultInput = z.object({
  goalId: z.string().min(1),
  toolCallId: z.string().min(1),
});
const GoalToolResultOutput = z.object({
  found: z.boolean(),
  toolName: z.string().optional(),
  input: z.string().optional(),
  output: z.string().optional(),
});

// Verifier-first goals. Contracts only; handlers live in apps/web-api.
// Failure modes (oRPC code -> HTTP): NOT_FOUND 404, CONFLICT 409, FORBIDDEN 403,
// UNPROCESSABLE_CONTENT 422, BAD_REQUEST 400, GONE 410.
const GoalChecksGetInput = z.object({ id: z.string().min(1) });
const GoalChecksGetOutput = z.object({
  draft: GoalCheckDraftSchema.nullable(),
  lock: GoalCheckLockSchema.nullable(),
  tier: ApprovalTierSchema,
  /** `approvalWarnings` codes: `weak_spec`, `docker_unavailable`, `already_passing:<checkId>`, `workspace_modified:<n>`. */
  warnings: z.array(z.string()),
  /** `describeCheck` lines of each check in the latest draft, keyed by check id. */
  facts: z.record(z.string(), z.array(z.string())),
  /** What makes a check T2 (`T2_TRIGGERS`, goal-verifier), for the tier tooltip. */
  t2Triggers: z.array(z.string()),
  /** Per-check strength of the latest draft (`checkStrength`, goal-verifier), keyed by check id. */
  strengths: z.record(z.string(), z.enum(['strong', 'weak'])),
});

const GoalChecksApproveInput = z.object({
  id: z.string().min(1),
  rev: z.number().int().min(1),
  draftSha256: z.string().regex(/^[0-9a-f]{64}$/),
  acknowledgeWeak: z.boolean().optional(),
});
const GoalChecksApproveOutput = z.object({ lock: GoalCheckLockSchema });

const GoalChecksEditInput = z.object({ id: z.string().min(1), spec: VerifierSpecSchema });
const GoalChecksEditOutput = z.object({ draft: GoalCheckDraftSchema });

const GoalChecksDraftInput = z.object({ id: z.string().min(1) });
const GoalChecksDraftOutput = z.object({
  ok: z.boolean(),
  reason: z
    .enum([
      'not_found',
      'wrong_status',
      'locked',
      'verifier_off',
      'no_attempts_left',
      'unavailable',
      'no_checks_proposed',
    ])
    .optional(),
});

const GoalChecksRejectInput = z.object({
  id: z.string().min(1),
  reason: z.string(),
  runUnverified: z.boolean(),
});
const GoalChecksRejectOutput = z.object({ goal: GoalSchema });

const GoalReviewGetInput = z.object({ id: z.string().min(1) });
const GoalReviewGetOutput = z.object({
  reason: z.string(),
  attemptN: z.number().int(),
  verdict: VerdictSchema.nullable(),
  evidence: z.array(EvidenceRowSchema),
  /** A retry is recorded and waits for a host to start it. */
  pendingRetry: z.boolean(),
});

const GoalReviewDecideInput = z.object({
  id: z.string().min(1),
  kind: z.enum(['accept', 'reject', 'retry']),
  note: z.string(),
});
const GoalReviewDecideOutput = z.object({ goal: GoalSchema });

const GoalEvidenceListInput = z.object({
  id: z.string().min(1),
  attemptN: z.number().int().optional(),
});
const GoalEvidenceListOutput = z.object({ rows: z.array(EvidenceRowSchema) });

const GoalEvidenceGetInput = z.object({ id: z.string().min(1), evidenceId: z.string().min(1) });
const GoalEvidenceGetOutput = z.object({
  mime: z.string(),
  text: z.string(),
  redacted: z.boolean(),
  truncated: z.boolean(),
});

const GoalReopenInput = z.object({ id: z.string().min(1), reason: z.string().min(1) });
const GoalReopenOutput = z.object({ goal: GoalSchema });

const GoalMetricsInput = z.object({ sinceDays: z.number().int().min(1).max(3650).optional() });

/** @experimental */
export const goals = {
  get: oc.input(GoalGetInput).output(GoalGetOutput),
  list: oc.input(GoalListInput).output(GoalListOutput),
  steer: oc.input(GoalSteerInput).output(GoalSteerOutput),
  ask: oc.input(GoalAskInput).output(GoalAskOutput),
  cancel: oc.input(GoalCancelInput).output(GoalCancelOutput),
  resume: oc.input(GoalResumeInput).output(GoalResumeOutput),
  create: oc.input(GoalCreateInput).output(GoalCreateOutput),
  settings: oc.output(GoalSettingsOutput),
  toolResult: oc.input(GoalToolResultInput).output(GoalToolResultOutput),
  checks: {
    get: oc.input(GoalChecksGetInput).output(GoalChecksGetOutput),
    approve: oc.input(GoalChecksApproveInput).output(GoalChecksApproveOutput),
    edit: oc.input(GoalChecksEditInput).output(GoalChecksEditOutput),
    reject: oc.input(GoalChecksRejectInput).output(GoalChecksRejectOutput),
    draft: oc.input(GoalChecksDraftInput).output(GoalChecksDraftOutput),
  },
  review: {
    get: oc.input(GoalReviewGetInput).output(GoalReviewGetOutput),
    decide: oc.input(GoalReviewDecideInput).output(GoalReviewDecideOutput),
  },
  evidence: {
    list: oc.input(GoalEvidenceListInput).output(GoalEvidenceListOutput),
    get: oc.input(GoalEvidenceGetInput).output(GoalEvidenceGetOutput),
    prune: oc.input(GoalEvidencePruneInputSchema).output(GoalEvidencePruneOutputSchema),
  },
  reopen: oc.input(GoalReopenInput).output(GoalReopenOutput),
  metrics: oc.input(GoalMetricsInput).output(VerifierMetricsSchema),
  verifierStatus: oc.output(GoalVerifierStatusSchema),
};

// ---------------------------------------------------------------------------
// Tasks — background-job (detached spawn-and-continue) surface
//
// Reads plus cancel, steer and resume: `list` enumerates jobs (optionally scoped to a
// root session), `get` reads one job with its ordered event trail (null when
// absent), `cancel` requests cancellation, `resume` requeues a `stale` job. The JobStore is the source of
// truth; the server maps rows to the wire schemas in `schemas.ts`.
// ---------------------------------------------------------------------------

const TasksListInput = z.object({ rootSessionKey: z.string().optional() });
const TasksListOutput = z.array(BackgroundJobSummarySchema);

const TasksGetInput = z.object({ id: z.string().min(1) });
const TasksGetOutput = BackgroundJobDetailSchema.nullable();

const TasksCancelInput = z.object({ id: z.string().min(1) });
const TasksCancelOutput = z.object({ ok: z.boolean() });

// Steer a running job. The cap is `JOB_STEER_MAX_CHARS` (the store enforces it
// too; zod rejects early with 400). Whitespace-only text is rejected with a
// refine, not `.trim()`, so a valid payload reaches the handler unchanged.
const TasksResumeInput = z.object({ id: z.string().min(1) });
const TasksResumeOutput = z.object({ ok: z.boolean() });

const TasksSteerInput = z.object({
  id: z.string().min(1),
  text: z
    .string()
    .min(1)
    .max(JOB_STEER_MAX_CHARS)
    .refine((t) => t.trim().length > 0, 'text must not be blank'),
});
const TasksSteerOutput = z.object({ steerId: z.number().int() });

// Cursor read of a job's event trail: rows with `seq > afterSeq`, oldest first.
const TasksEventsInput = z.object({
  id: z.string().min(1),
  afterSeq: z.number().int().optional(),
  limit: z.number().int().min(1).max(500).optional(),
});
const TasksEventsOutput = z.array(BackgroundJobEventSchema);

/** @experimental */
export const tasks = {
  list: oc.input(TasksListInput).output(TasksListOutput),
  get: oc.input(TasksGetInput).output(TasksGetOutput),
  cancel: oc.input(TasksCancelInput).output(TasksCancelOutput),
  steer: oc.input(TasksSteerInput).output(TasksSteerOutput),
  // Requeue a `stale` job whose runner declares `resume: 'session'`; continues its child session.
  resume: oc.input(TasksResumeInput).output(TasksResumeOutput),
  events: oc.input(TasksEventsInput).output(TasksEventsOutput),
};

// ---------------------------------------------------------------------------
// Digest — read-only view of the most recent weekly governed-learning digest
//
// The weekly digest writes Markdown to `~/.ethos/digests/<ISO-week>.md`.
// `digest.latest` returns the newest file (or null when none exist).
// `digest.generate` builds + writes the current ISO week's digest on demand
// (the same generator the weekly cron / `ethos digest run` drives), returning
// it — or null when there are no user personalities to report on.
// ---------------------------------------------------------------------------

/** @experimental */
export const digest = {
  latest: oc.output(DigestLatestSchema.nullable()),
  generate: oc.output(DigestLatestSchema.nullable()),
};
