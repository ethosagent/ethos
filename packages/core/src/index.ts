export type { ClarifyRequestInput } from '@ethosagent/types';
// The declaration grammar itself lives in the contracts layer so
// `@ethosagent/config` can share it without importing core.
export { parseModelDeclaration } from '@ethosagent/types';
export type {
  AgentEvent,
  AgentLoopConfig,
  DryRunToolPlan,
  KnownAgentEventType,
  RunOptions,
} from './agent-loop';
export { AgentLoop, isKnownAgentEvent, KNOWN_AGENT_EVENT_TYPES } from './agent-loop';
// plan decision-provider-personality §15.3 — the approver's private sink channel.
export { ApproverDecisionSinks } from './agent-loop/approver-decision-sinks';
// plan personality-memory-boundary G1 — the shared-audience rules for a running
// turn, and the chat-level audience questions asked outside one.
export {
  defaultEthosStateDirs,
  INCOGNITO_READ_READMITTABLE_TOOLS,
  INCOGNITO_READMITTED_TOOLS,
  MISSION_CONTAINED_EXEC_TOOLS,
  memoryFlushForbidden,
  ROOM_AUDIENCE_METADATA_KEY,
  resolveTurnAudience,
  SHARED_AUDIENCE_EXCLUDED_TOOLS,
  withSharedAudienceExclusions,
} from './agent-loop/audience';
// tools-as-code-api Lane B — the per-turn bridge (and its budget-counter
// companions) are exported so integration tests and non-loop surfaces can
// drive the EXACT enforcement path the loop wires, not a re-statement of it.
// `checkCostBudget` is the `cost-cap` half on its own, for spend that accrues
// outside a turn (the realtime voice tier's per-audio-minute accrual).
export {
  type BudgetExceeded,
  type BudgetRule,
  type CostBudget,
  checkCostBudget,
  checkTurnBudgets,
  haltNotice,
} from './agent-loop/budgets';
// Lane 1(b/c) — the gate's output-reserve constant, shared with wiring's
// startup floor diagnostic and window-scaled result budget so there is ONE
// reserve arithmetic, not a drifting copy.
export { DEFAULT_OUTPUT_RESERVE_TOKENS, pressureGateTokens } from './agent-loop/compaction';
// Personality deny rules — enforced in `enforceBeforeToolCall`; exported so the
// smart reviewer's verdict cache keys off the same canonical args form.
export { canonicalizeArgs, denyRuleReason, matchDenyRule } from './agent-loop/deny-rules';
// Lane 2b — the production session-replay serialization path, exported so
// restart-prefix tests (and any surface that rehydrates a session) render
// stored history through EXACTLY the code the live loop uses. A test-local
// serializer here would prove nothing (Hermes #4555 failure class).
export { dedupHistory, toLLMMessages } from './agent-loop/history';
export { reconstructFromWatermark, selectActiveWatermark } from './agent-loop/manual-compact';
// V-CP-2 — the cut-off line core yields when the output cap ends a reply; the
// gateway appends exactly this text to the delivered answer (`Gateway.runTurn`).
export { MAX_TOKENS_REPLY_NOTICE } from './agent-loop/output-cap';
// The app-layer half of fs_reach enforcement. Exported so the docker/ScopedStorage
// parity test drives EXACTLY the scope the loop builds, not a re-statement of it.
export { buildScopedStorage } from './agent-loop/scoped-storage';
// Lane 3(b) — declared small-window toolset parsing, shared with wiring's
// startup narrowing diagnostic so both read the declaration identically.
// Per-personality small-window mode — the seam wiring's resolver implements.
export type { SmallWindowOverlay, SmallWindowResolver } from './agent-loop/small-window';
export { parseSmallWindowToolset } from './agent-loop/small-window-toolset';
export {
  type BeforeToolCallDecision,
  createTurnBudgetCounters,
  enforceBeforeToolCall,
  recordToolCallForBudgets,
  type TurnBudgetCounters,
} from './agent-loop/stages/per-call-enforcement';
// Exported with `enforceBeforeToolCall` for the one tool path that runs outside
// `AgentLoop.run()`: the realtime voice host (extensions/tools-voice/src/realtime-host.ts).
export {
  type ResultRedactionDeps,
  redactToolResultSecrets,
} from './agent-loop/stages/result-redaction';
export {
  SCRIPT_CALLS_PER_EXECUTION,
  SCRIPT_RESULT_BUDGET_CHARS,
  ScriptToolBridge,
  type ScriptToolBridgeDeps,
} from './agent-loop/stages/script-tool-bridge';
// reach-and-containment Part 1 — on-demand tool loading. Exported for wiring's
// `tool_loading` resolver + startup diagnostic and `ethos bench context`, so
// the bench measures the SAME composition the loop sends.
export { persistLoaded } from './agent-loop/stages/tool-search';
export { DEFAULT_STREAMING_TIMEOUT_MS } from './agent-loop/streaming-timeout';
// plan decision-provider-jev §8.3 — the tier router seam wiring builds against.
export type { TierRouter } from './agent-loop/tier-router';
export {
  buildToolSearchDefinition,
  composeDefinitions,
  MAX_LOADED_TOOLS,
  resolvePinned,
  searchTools,
  TOOL_SEARCH_DEFINITION,
  TOOL_SEARCH_NAME,
  type ToolLoadingPlan,
  type ToolLoadingResolver,
} from './agent-loop/tool-loading';
// D7 — the turn's model resolution (the six rungs plus the D11b empty-registry
// shim), exported so wiring's character sheet asks the enforcer the turn runs
// rather than restating it.
export type { TurnModel, TurnModelResult } from './agent-loop/turn-model';
export { describeResolutionFailure, resolveTurnModel } from './agent-loop/turn-model';
export type { LoopUsageConfig } from './agent-loop/usage-charges';
export { buildAttachmentAnnotation } from './attachment-annotation';
export { deriveBotKey } from './bot-key';
export { toolsDeclaringNetwork } from './capability-reach';
export type { CapabilityBackends, CapabilityScopeIds } from './capability-resolver';
export { resolveCapabilities } from './capability-resolver';
export type { CapabilityValidationError } from './capability-validator';
export { validateRegistration } from './capability-validator';
export type { ChannelModeDecision, ChannelModeInputs } from './channel-mode';
export { evaluateChannelMode } from './channel-mode';
export type { ChannelModeParser, ChannelOverrideEntry } from './channel-overrides';
export { ChannelOverrideStore } from './channel-overrides';
export type { ChannelPresence, ChannelPresenceResolver } from './channel-presence';
export { mentionsPersonalityName } from './channel-presence';
export {
  INCOGNITO_MAX_AGE_MS,
  INCOGNITO_METADATA_KEY,
  INCOGNITO_REFUSAL,
  incognitoSessionMetadata,
  isIncognitoSession,
  isMissionSessionKey,
  isSharedSession,
  MISSION_SESSION_KEY_PREFIX,
  MISSION_SESSION_REFUSAL,
  PERSONALITY_MEMORY_WITHHELD_METADATA_KEY,
  type PrivateChatSet,
  privateChatSetFrom,
  sessionAudienceStampFor,
  targetAudience,
  turnWasShared,
} from './chat-audience';
export {
  ClarifyBridge,
  type ClarifyBridgeOptions,
  ClarifyNoSurfaceError,
  type ClarifyOriginLane,
  type ClarifyOriginResolver,
  type ClarifyPresenter,
  type ClarifyResolvedListener,
  ClarifyTimedOutNoDefaultError,
} from './clarify/clarify-bridge';
export {
  buildClarifyEscalationNotice,
  type ClarifyEscalationDeps,
  type ClarifyNoticeTarget,
  DEFAULT_ESCALATION_DELAY_MS,
  sweepClarifyEscalations,
} from './clarify/escalation-notifier';
export { FileClarifyStore } from './clarify/file-clarify-store';
export {
  type ClarifyRespondOutcome,
  type ClarifyUnresolvedReason,
  clarifyUnresolvedMessage,
} from './clarify/respond-outcome';
export { isClarifyAnswerableOn } from './clarify/takeover-handback';
export { clarifyPromptText, webPageUrlFor } from './clarify/takeover-prompt';
export { type ConformanceResult, validateContextEngine } from './context-engines/conformance';
export { DropOldestEngine } from './context-engines/drop-oldest';
export { ReferencePreservingEngine } from './context-engines/reference-preserving';
export {
  DefaultContextEngineRegistry,
  type DefaultContextEngineRegistryOptions,
} from './context-engines/registry';
export { SemanticSummaryEngine, type SummarizerFn } from './context-engines/semantic-summary';
export { TieredSummaryEngine } from './context-engines/tiered-summary';
export {
  estimateMessagesTokens,
  estimateMessageTokens,
  estimateTokens,
} from './context-engines/token-estimator';
export { ContextStore } from './context-store';
export { InMemorySessionStore } from './defaults/in-memory-session';
export type { InMemoryToolContextOptions } from './defaults/in-memory-tool-context';
export { makeTestToolContext } from './defaults/in-memory-tool-context';
export { NoopMemoryProvider } from './defaults/noop-memory';
export { DefaultPersonalityRegistry } from './defaults/noop-personality';
export { redactArgs, synthesizeDryRunCapResult, synthesizeDryRunResult } from './dry-run';
export {
  type ExecutionConformanceResult,
  runExecutionConformance,
} from './execution/conformance';
export type { SessionLifecycleEvent, SessionManagerOptions } from './execution/session-manager';
export { SessionManager } from './execution/session-manager';
// The ONE fs_reach derivation. Both enforcement layers — ScopedStorage
// (app) and the docker backend's bind mounts (OS) — consume this; a second
// copy would drift into silent data loss (writes permitted but never mounted).
export {
  declaredWorkdirs,
  deriveDocumentsRoots,
  deriveFsReachPaths,
  EmptySubstitutionError,
  type FsReachVars,
  PERSONALITY_DEFINITION_ENTRIES,
  personalityAssetDir,
  personalityWriteDeny,
  substitute,
} from './fs-reach';
export { DefaultHookRegistry } from './hook-registry';
export type { VoiceLaneClient, VoiceLaneClientKind } from './lane-key';
export {
  buildLaneKey,
  laneKeyBotKey,
  laneKeyChatId,
  satelliteLaneKey,
  voiceLaneKey,
} from './lane-key';
export type { LearnRequest } from './learn';
export { buildLearnPrompt, parseLearnArgs } from './learn';
export type { LocalToolTransportLiveCtx } from './local-tool-transport';
export { LocalToolTransport } from './local-tool-transport';
export {
  EagerPrefetchPolicy,
  LastWriteWinsPolicy,
  LazyOnDemandPolicy,
  MemoryConflictError,
} from './memory-policies';
// The ONE model resolver (plan/phases/model-registry.md D7/D17/D25). The rung
// order, the declaration grammar and the deviation copy have exactly one
// implementation each; every surface that answers "which model, and why"
// consumes these rather than restating them.
export type { LegacyDeclarationMapping } from './model-resolution';
export {
  attemptWithFallbacks,
  describeDeviation,
  ModelFallbacksExhaustedError,
  mapLegacyModelDeclaration,
  resolveModel,
} from './model-resolution';
export { DefaultNotificationRouter } from './notification-router';
export type { AgentLoopObservability } from './observability/agent-loop-observability';
export { assertWithinBase, BoundaryEscapeError } from './path-boundary';
export type { PluginFactory } from './plugin-registry';
export { PluginRegistry } from './plugin-registry';
export type {
  ChainedProviderOptions,
  ChainFailoverEvent,
  ReachableProviderEntry,
} from './providers/chained-provider';
export {
  ChainedProvider,
  markServerCompaction,
  providerEntriesOf,
  servesServerCompaction,
  tagProviderEntry,
} from './providers/chained-provider';
export { DefaultDocumentExtractorRegistry } from './providers/document-extractor-registry';
export { DefaultExecutionBackendRegistry } from './providers/execution-registry';
export { DefaultJobRunnerRegistry } from './providers/job-runner-registry';
export { DefaultLLMProviderRegistry } from './providers/llm-registry';
export { DefaultMemoryProviderRegistry } from './providers/memory-registry';
export {
  BackgroundBudgetSkipped,
  isMeteredProvider,
  MeteredProvider,
  type MeteredProviderOptions,
} from './providers/metered-provider';
export { DefaultRealtimeVoiceProviderRegistry } from './providers/realtime-registry';
export { DefaultStorageRegistry } from './providers/storage-registry';
export { DefaultSttProviderRegistry } from './providers/stt-registry';
export type { TransientRetryOptions } from './providers/transient-retry';
export { fetchWithTransientRetry } from './providers/transient-retry';
export { DefaultTtsProviderRegistry } from './providers/tts-registry';
export type {
  RealtimeEntrySelection,
  RealtimeProviderForPersonality,
  ResolvedVoicePreferences,
  ResolveRealtimeForPersonalityOptions,
  ResolveRealtimeOptions,
  ResolveSttForPersonalityOptions,
  ResolveSttOptions,
  ResolveTtsForPersonalityOptions,
  ResolveTtsOptions,
  ResolveVoicePreferencesOptions,
  ResolveVoiceProviderOptions,
  SelectRealtimeEntryOptions,
  SelectSttEntryOptions,
  SelectTtsEntryOptions,
  SelectVoiceEntryOptions,
  SttEntrySelection,
  SttProviderForPersonality,
  TtsEntrySelection,
  TtsProviderForPersonality,
  VoiceEntrySelection,
  VoiceEntrySelectionReason,
  VoiceResolution,
  VoiceResolutionErrorCode,
} from './providers/voice-resolution';
export {
  realtimeEntryProviderConfig,
  resolveRealtimeProvider,
  resolveRealtimeProviderForPersonality,
  resolveSttProvider,
  resolveSttProviderForPersonality,
  resolveTtsProvider,
  resolveTtsProviderForPersonality,
  resolveVoicePreferences,
  selectRealtimeEntry,
  selectSttEntry,
  selectTtsEntry,
  sttEntryProviderConfig,
  ttsEntryProviderConfig,
  unwrapVoiceResolution,
  VoiceProviderError,
} from './providers/voice-resolution';
export { DefaultWorldGraphProviderRegistry } from './providers/world-registry';
export { InMemoryRequestDumpStore } from './request-dump-store';
export {
  type AgentSafetyConformanceResult,
  runAgentSafetyConformance,
} from './safety-conformance';
export { stripAnsiEscapes } from './sanitize-output';
export type { SafeFetchFn, SecretsBackend } from './scoped';
export {
  minimalHostEnv,
  ScopedFetchImpl,
  ScopedFsImpl,
  ScopedProcessImpl,
  ScopedSecretsImpl,
} from './scoped';
// MESH-TAINT: a tool that hands text to another process's run (the mesh tools,
// extensions/tools-delegation) reads its call's taint here to send it along.
export { runIsTainted } from './scoped/run-taint';
export type { ScriptExclusionCategory, ScriptSafeToolMeta } from './script-safe';
export { scriptCallableFor, scriptExclusionError, scriptExclusionFor } from './script-safe';
export {
  type ForkSessionOptions,
  type ForkSessionResult,
  familyRootKey,
  forkSession,
  forkSessionKey,
  listBranches,
} from './session-fork';
export {
  editablePromptText,
  listRewindPoints,
  type RewindPoint,
  type RewindSessionResult,
  type RewindTarget,
  rewindSession,
} from './session-rewind';
export { SimpleCompletionImpl } from './simple-completion';
export type { SpokenStyleInjectorOptions } from './spoken-style-injector';
export { createSpokenStyleInjector, SPOKEN_STYLE_BLOCK } from './spoken-style-injector';
export { applyTemporalDecay, parseTemporalBound, toJournalKey } from './temporal';
export { DefaultToolResultReducerRegistry } from './tool-reducer-registry';
export { DefaultToolRegistry } from './tool-registry';
export type { ResolveToolSecretRefOptions, ToolSecretRung } from './tool-secret-ref';
export { resolveToolSecretRef } from './tool-secret-ref';
export { SsrfError, type ValidateUrlOptions, validateUrl } from './url-validator';
export { activeUsageScope, withUsageScope } from './usage-scope';
// Voice V2 Lane 6a — the durable per-lane `/voice` mode, shared by the gateway
// and web-api so a mode set on one surface is the same fact on the other.
export {
  LaneVoiceModeStore,
  type LaneVoiceModeStoreOptions,
  laneVoiceModePath,
} from './voice/lane-voice-mode';
export { buildVoiceOriginAnnotation, VOICE_ORIGIN_TAG } from './voice-origin';
