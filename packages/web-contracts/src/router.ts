import { backup, execution } from './routes/backup-execution';
import { catalog } from './routes/catalog';
import { approvals, chat, clarify, onboarding, tools } from './routes/chat-tools';
import { config } from './routes/config';
import { cron, debug, evolver, skills } from './routes/cron-skills';
import { a2a, amendments, channels, deliveries, learning, outbox, usage } from './routes/delivery';
import { desktop } from './routes/desktop';
import { documents, recipes } from './routes/docs-recipes';
import { evalSuite } from './routes/eval-suite';
import { evolution } from './routes/evolution';
import { experience } from './routes/experience';
import { constitution, initiatives } from './routes/initiatives';
import { apiKeys, credentials, keys, namedSecrets, toolSettings } from './routes/keys';
import { batch, evalNs, kanban, memory, mesh, teams } from './routes/memory-lab';
import { missions } from './routes/missions';
import { decisions, meta, modelRegistry, models } from './routes/models';
import {
  admin,
  context,
  dashboards,
  digest,
  files,
  goals,
  slashCommands,
  tasks,
} from './routes/ops';
import { personalities } from './routes/personalities';
import { mcp, platforms, plugins } from './routes/platforms-plugins-mcp';
import { sandboxes } from './routes/sandboxes';
import { activity, sessions } from './routes/sessions-activity';
import { shares } from './routes/shares';
import { voice } from './routes/voice';
import { worlds } from './routes/worlds';

export { type ModelRegistryAdoptedModel, ModelRegistryAdoptedModelSchema } from './routes/_shared';
export type {
  BackupArchive,
  BackupCreateResult,
  BackupLastRun,
  BackupRestoreResult,
  BackupSchedule,
  BackupScopeName,
  BackupStatus,
  BackupStoreRow,
  ExecutionHealthCheck,
  ExecutionProbeResult,
  ExecutionProbeState,
  SandboxProviderEntry,
} from './routes/backup-execution';
export {
  defaultSandboxProxyPrefix,
  pluginFieldSpec,
  SandboxActivityBufferLines,
  SandboxBounds,
  SandboxDomainRegex,
  SandboxEnvNameRegex,
  SandboxMaxCostUsd,
  type SandboxProviderFieldKind,
  type SandboxProviderFieldSpec,
  SandboxProviderFields,
  SandboxProxyDefaultHeader,
  SandboxProxyMaxHosts,
  SandboxProxyMaxPrefix,
  SandboxProxyRefusedHeaders,
  SandboxSeedDepth,
  SandboxWorkloadKinds,
  sandboxProviderFieldValueError,
  sandboxProxyHeaderError,
  sandboxProxyHostError,
  sandboxProxyPrefixError,
} from './routes/config-sandbox';
export { type KeyBlobDetails, KeyBlobDetailsSchema } from './routes/keys';
export {
  type DecisionProviderType,
  DecisionProviderTypeSchema,
  type DecisionProviderUser,
  DecisionProviderUserSchema,
  type DecisionProviderView,
  DecisionProviderViewSchema,
  DecisionsListOutput,
  type DecisionsListResult,
  DecisionsTestInput,
  DecisionsTestOutput,
  type DecisionsTestResult,
  type DecisionTestErrorCode,
  DecisionTestErrorCodeSchema,
  ModelCatalogOutput,
  type ModelCredentialStatus,
  ModelCredentialStatusSchema,
  type ModelProviderEntryView,
  ModelProviderEntryViewSchema,
  type ModelReferent,
  ModelReferentSchema,
  ModelRegistryAddProviderInput,
  ModelRegistryAddProviderOutput,
  type ModelRegistryAddProviderRequest,
  type ModelRegistryAddProviderResult,
  ModelRegistryBindableRoleSchema,
  type ModelRegistryChainModel,
  ModelRegistryChainModelSchema,
  type ModelRegistryEntryView,
  ModelRegistryEntryViewSchema,
  ModelRegistryImportChainInput,
  ModelRegistryImportChainOutput,
  type ModelRegistryImportChainResult,
  ModelRegistryListOutput,
  type ModelRegistryListResult,
  ModelRegistryProblemSchema,
  type ModelRegistryProblemView,
  type ModelRegistryProviderRefusal,
  ModelRegistryProviderRefusalSchema,
  ModelRegistryProviderWriteOutput,
  type ModelRegistryProviderWriteResult,
  type ModelRegistryRefusal,
  ModelRegistryRefusalSchema,
  ModelRegistryRemoveInput,
  ModelRegistryRemoveOutput,
  type ModelRegistryRemoveResult,
  ModelRegistryTestAllOutput,
  type ModelRegistryTestAllResult,
  ModelRegistryTestInput,
  ModelRegistryTestOutput,
  type ModelRegistryTestResult,
  ModelRegistryUpdateProviderInput,
  ModelRegistryUpsertInput,
  type ModelRegistryUpsertRequest,
  ModelRegistryWriteOutput,
  type ModelRegistryWriteResult,
} from './routes/models';
export type { DockerAbsentWire, ExecutionPostureWire } from './routes/personalities';
export {
  SandboxPricingSchema,
  SandboxProbeSchema,
  type SandboxSettingField,
  SandboxSettingFieldSchema,
} from './routes/sandbox-provider-schemas';
export {
  type SandboxActivityEvent,
  SandboxActivityEventSchema,
  SandboxActivityKinds,
  type SandboxesOutputs,
  type SandboxInspectResult,
  type SandboxListEntry,
  type SandboxWorkspaceDetail,
} from './routes/sandboxes';
export type { ActivityHistoryItemWire, ContextAnatomyWire } from './routes/sessions-activity';
export {
  type CallDetail,
  CallDetailSchema,
  type CallDirection,
  CallDirectionSchema,
  type CallStatus,
  CallStatusSchema,
  type CallSummary,
  CallSummarySchema,
  CallTierSchema,
} from './routes/voice';

// oRPC contract — single source of truth for the web control plane.
// `apps/web-api` (server) calls `implement(contract)` against this.
// `apps/web` (client) calls `createORPCClient(link)` typed as
// `ContractRouterClient<typeof contract>`. Both ends fail to compile if the
// shapes drift.
//
// v0 surface: sessions / personalities (read-only) / chat / tools /
// onboarding / config. v0.5 (cron, skills, mesh) and v1 (memory, comms,
// plugins, settings, batch, eval) namespaces land in their own phases.

// ---------------------------------------------------------------------------
// Root contract — every namespace mounted under one symbol
// ---------------------------------------------------------------------------

export const contract = {
  sessions,
  activity,
  personalities,
  chat,
  tools,
  approvals,
  clarify,
  onboarding,
  config,
  debug,
  cron,
  skills,
  slashCommands,
  evolver,
  mesh,
  memory,
  plugins,
  mcp,
  platforms,
  batch,
  eval: evalNs,
  evalSuite,
  kanban,
  teams,
  apiKeys,
  meta,
  models,
  modelRegistry,
  decisions,
  desktop,
  dashboards,
  admin,
  context,
  files,
  goals,
  tasks,
  digest,
  voice,
  deliveries,
  usage,
  outbox,
  learning,
  experience,
  amendments,
  channels,
  a2a,
  namedSecrets,
  credentials,
  keys,
  toolSettings,
  documents,
  recipes,
  catalog,
  backup,
  execution,
  sandboxes,
  shares,
  initiatives,
  constitution,
  missions,
  worlds,
  evolution,
};

export type Contract = typeof contract;
