import type {
  AgentEvent,
  AgentSafety,
  ContentStore,
  ContextEngineLLMHandle,
  ContextEngineRegistry,
  ContextInjector,
  ContextLog,
  DryRunToolPlan,
  HookRegistry,
  LLMProvider,
  Logger,
  MemoryProvider,
  ModelResolutionContext,
  PersonalityConfig,
  PersonalityRegistry,
  RequestDumpStore,
  SessionStore,
  SteerSink,
  Storage,
  ToolRegistry,
  UsageAttribution,
  UsageSourceKind,
  VoiceTurnOrigin,
} from '@ethosagent/types';
import { createApprovalPostureGuard } from './agent-loop/approval-posture';
import { budgetGuardEvents, checkTurnBudgets, updateDenialStreak } from './agent-loop/budgets';
import { compactSession, type ManualCompactionResult } from './agent-loop/manual-compact';
import { applySamplingDefaults, type ModelSamplingDefaults } from './agent-loop/sampling';
import { historyLimitFor, withSmallWindow } from './agent-loop/small-window';
import { assembleContext, type MemoryPrefetchGate } from './agent-loop/stages/context-assembly';
import { recoverFromOverflow } from './agent-loop/stages/overflow-recovery';
import {
  createTurnBudgetCounters,
  recordToolCallForBudgets,
  resolveRunDowngrade,
} from './agent-loop/stages/per-call-enforcement';
import type { ResultRedactionDeps } from './agent-loop/stages/result-redaction';
import { ScriptToolBridge } from './agent-loop/stages/script-tool-bridge';
import type { StreamStepDeps } from './agent-loop/stages/stream-step';
import { streamStep } from './agent-loop/stages/stream-step';
import { settleTextEnd } from './agent-loop/stages/text-end';
import { processTools } from './agent-loop/stages/tool-processing';
import { persistAbortedToolCalls } from './agent-loop/stages/tool-rejection';
import { createTurnUsage, finalizeTurn, flushTurnUsage } from './agent-loop/stages/turn-finalizer';
import { resolvePersonality, setupTurn } from './agent-loop/stages/turn-setup';
import { replyAfterWatcherPause } from './agent-loop/stages/watcher-pause';
import { steerVisionFor } from './agent-loop/steer';
import { DEFAULT_STREAMING_TIMEOUT_MS } from './agent-loop/streaming-timeout';
import type { TierEscalationRef } from './agent-loop/tier-escalation';
import { isToolPermitted } from './agent-loop/tool-permitted';
import type { LoopDeps } from './agent-loop/turn-context';
import { TurnDecisions, withDecisionEvents } from './agent-loop/turn-decisions';
import { buildTurnEndCtx, maybeConsolidateAtTurnEnd } from './agent-loop/turn-end';
import { emptyModelResolution } from './agent-loop/turn-model';
import { meteredFor, withSessionKeyScope } from './agent-loop/usage-charges';
import {
  ageRunImages,
  DEFAULT_RUN_IMAGE_WINDOW,
  type RunImageWindow,
} from './agent-loop/vision-aging';
import { createWatcherTap } from './agent-loop/watcher-tap';
import type { ClarifyBridge } from './clarify/clarify-bridge';
import { DefaultContextEngineRegistry } from './context-engines/registry';
import { ContextStore } from './context-store';
import { InMemorySessionStore } from './defaults/in-memory-session';
import { NoopMemoryProvider } from './defaults/noop-memory';
import { DefaultPersonalityRegistry } from './defaults/noop-personality';
import { DefaultHookRegistry } from './hook-registry';
import type { AgentLoopObservability } from './observability/agent-loop-observability';
import { DefaultToolRegistry } from './tool-registry';

// AgentEvent lives in @ethosagent/types (Phase 1). Core re-exports for
// backwards compatibility — all existing consumers import from here.
export {
  type AgentEvent,
  type DryRunToolPlan,
  isKnownAgentEvent,
  KNOWN_AGENT_EVENT_TYPES,
  type KnownAgentEventType,
  type ToolProgressAudience,
} from '@ethosagent/types';
export { checkMcpEnabled, checkMcpRejectArgs } from './agent-loop/mcp-policy';

// ---------------------------------------------------------------------------
// Config
// ---------------------------------------------------------------------------

export interface AgentLoopConfig {
  llm: LLMProvider;
  tools?: ToolRegistry;
  personalities?: PersonalityRegistry;
  memory?: MemoryProvider;
  /**
   * Phase 3 — team id. When set, AgentLoop stamps `teamId` on every
   * `ToolContext` so team memory tools can route to the correct team scope.
   * Absent when running solo.
   */
  teamId?: string;
  session?: SessionStore;
  hooks?: HookRegistry;
  injectors?: ContextInjector[];
  /**
   * Maps each plugin-registered injector to its plugin id so AgentLoop can
   * gate injectors by personality. Built-in injectors are absent (always fire).
   * Populated by PluginApiImpl.registerInjector(); passed through from wiring.
   */
  injectorPluginIds?: Map<ContextInjector, string>;
  /**
   * Base Storage instance handed to tools via `ToolContext.storage` after
   * being decorated with a ScopedStorage that enforces the active
   * personality's `fs_reach` allowlist. When unset, ToolContext.storage is
   * left undefined and tools fall back to unrestricted node:fs (legacy
   * behavior — existing CLI/TUI tests don't need a storage instance).
   */
  storage?: Storage;
  /** Optional attachment cache for text-file inlining at context assembly. */
  attachmentCache?: import('@ethosagent/types').AttachmentCache;
  /**
   * Absolute path to ~/.ethos/ used for `${ETHOS_HOME}` substitution in
   * `fs_reach` paths. Defaults to `${HOME}/.ethos`. Required only when
   * `storage` is set.
   */
  dataDir?: string;
  /** G1-5 — wholly private dirs beyond `dataDir`'s layout (the vault root), refused on shared turns (`sharedTurnDenyFor`). */
  privateMemoryRoots?: readonly string[];
  /**
   * Optional observability adapter. When provided, AgentLoop records traces,
   * spans, and events for LLM calls, tool calls, and errors via typed
   * domain helpers. When absent, behaviour is identical to before — no
   * observability writes occur.
   */
  observability?: AgentLoopObservability;
  // D7 — registry + role bindings + `modelRouting` + (team) manifest slots, read by
  // `resolveTurnModel`; replaces the bare `modelRouting` map. Absent → the D11b legacy path.
  modelResolution?: ModelResolutionContext;
  modelSampling?: ModelSamplingDefaults; // §7 — applied when the per-call value is unset
  // biome-ignore format: §5 gate + Phase 3 turn-end/overflow/engine + Lane 1a knobs; one line keeps agent-loop.ts under the size guardrail.
  compaction?: { pressure?: number; target?: number; charsPerToken?: number; gateDelta?: number; autoCompact?: boolean; retryOnOverflow?: boolean; abortOnSummaryFailure?: boolean; defaultEngine?: string; maxContextTokens?: number; minTailUserMessages?: number; maxSingleToolResultTokens?: number; contextWindowFor?: (model: string) => number | undefined };
  // biome-ignore format: Phase 3 silent memory-flush knobs (docs on LoopDeps.memoryConsolidation); one line keeps agent-loop.ts under the size guardrail.
  memoryConsolidation?: { enabled?: boolean; flushThreshold?: number; timeboxMs?: number; maxTokens?: number; maxDeltaChars?: number; minMessagesSinceFlush?: number };
  // biome-ignore format: §2/Phase 4 prompt-economy knobs (docs on LoopDeps.promptBudget); one line keeps agent-loop.ts under the size guardrail.
  promptBudget?: { compactPrelude?: boolean; memorySnapshotCap?: number; suppressMemoryGuidance?: boolean; memoryIndexMode?: boolean; skillsIndexMode?: boolean };
  /**
   * Per-personality memory provider registry. Maps provider names ('markdown',
   * 'vector', plugin-registered names) to factory functions. When a personality
   * declares `memory.provider`, AgentLoop resolves from this map.
   */
  memoryProviders?: Map<
    string,
    (options?: Record<string, unknown>) => MemoryProvider | Promise<MemoryProvider>
  >;
  /**
   * E4 — Pluggable context-engine registry. When unset, AgentLoop builds
   * a `DefaultContextEngineRegistry` (drop_oldest + semantic_summary
   * placeholder + reference_preserving). Each personality picks an engine
   * via `personality.context_engine`; unknown names fall back to
   * `drop_oldest` with a one-line warning.
   */
  contextEngines?: ContextEngineRegistry;
  /**
   * Context-engine LLM handle. When set, context engines receive it as
   * `opts.llm` on every `compact()` call — preferred over the summarizer
   * injected at engine construction time.
   */
  llmHandle?: ContextEngineLLMHandle;
  /**
   * Bridge for the `clarify` tool — the agent asks the user a structured
   * question mid-turn and waits. Optional: when unset, the `clarify` tool
   * reports `CLARIFY_NO_SURFACE` and the agent falls back to plain prose.
   */
  clarifyBridge?: ClarifyBridge;
  /**
   * Per-personality MCP tool policy loaded from mcp.yaml. NOT part of
   * PersonalityConfig (frozen schema). Passed through from wiring so
   * AgentLoop can build per-tool MCP allowlists in filterOpts.
   */
  mcpPolicy?: import('@ethosagent/types').McpPolicy;
  /** Optional document extractor registry for extracting text from uploaded files. */
  documentExtractors?: import('@ethosagent/types').DocumentExtractorRegistry;
  /**
   * Optional request dump store. When provided, AgentLoop appends a full
   * record of each LLM request/response for offline analysis and debugging.
   */
  requestDumpStore?: RequestDumpStore;
  /** Model-visible ⟺ logged (Phase B, plan/phases/model-visible-logged.md) —
   *  content-addressed blob store for Tier A/B context sections. Optional
   *  together with `contextLog`: unset either one and context-assembly's
   *  emit-on-change write path is a no-op. */
  contentStore?: ContentStore;
  /** Write-only log of which content hash was in effect per context section,
   *  emitted on change only. See `contentStore`. */
  contextLog?: ContextLog;
  /** v2.2 — Callback to emit tool invocation metrics to the diagnostic store.
   *  Wiring provides this; core never imports DiagnosticStore directly. */
  onToolMetric?: (opts: {
    pluginId: string;
    toolName: string;
    ok: boolean;
    durationMs: number;
    sessionId: string;
    turnId: string;
  }) => void;
  /** v2.2 — Pre-turn credential check (first missing credential, or null). Runs only when
   *  set AND the run passes `credentialPrompt`; `scope` = the turn's personality + allowed
   *  plugins. Must not throw. Built by `buildCredentialCheck` (packages/wiring). */
  credentialCheck?: (
    sessionKey: string,
    pendingUserMessage: string,
    scope: { personalityId: string; allowedPlugins: readonly string[] },
  ) => Promise<{
    pluginId: string;
    credentialKey: string;
    kind: 'oauth' | 'api_key' | 'text';
    label: string;
    description?: string;
    authUrl?: string;
  } | null>;
  /**
   * Ground-truth verification (R5) — checkers run at the end of every turn,
   * after `agent_done` and before `done`, comparing the final text against
   * what the turn's tools actually did. Fail-open and time-boxed; unset (the
   * default) means no audit runs and the turn ends exactly as it did before.
   */
  turnAuditors?: readonly import('@ethosagent/types').TurnAuditor[];
  /** Injected safety bundle — injection defense, redaction, and scoped storage. */
  safety: AgentSafety;
  /** Library output sink (Law 10). Carries the once-per-loop `ungated`
   *  approval-posture notice; omitted → the framework stays silent. */
  logger?: Logger;
  /** Part 1 on-demand tool loading; absent → unchanged (tool-loading-loop.test.ts). */
  toolLoading?: import('./agent-loop/tool-loading').ToolLoadingResolver;
  smallWindowResolver?: import('./agent-loop/small-window').SmallWindowResolver; // per-personality small-window mode; absent → options.smallWindow
  /** Per-personality tool exclusion, unioned with `RunOptions.toolsetExclude` (turn-setup.ts); must depend only on the personality. */
  personalityToolExclude?: (personality: PersonalityConfig) => string[];
  /** plan decision-provider-jev §8.3 — downgrade-only tier router, built in wiring;
   *  absent → no routing (`agent-loop/tier-router.ts`, pinned by tier-router.test.ts). */
  tierRouter?: import('./agent-loop/tier-router').TierRouter;
  /** §15.3 — the approver's private sink channel (agent-loop/approver-decision-sinks.ts). */
  approverDecisionSinks?: import('./agent-loop/approver-decision-sinks').ApproverDecisionSinks;
  /** Meters in-turn utility calls (plan background-usage-accounting §5.2); absent → unchanged. */
  usage?: import('./agent-loop/usage-charges').LoopUsageConfig;
  options?: {
    maxIterations?: number;
    historyLimit?: number;
    platform?: string;
    workingDir?: string;
    resultBudgetChars?: number;
    /**
     * Hard cap on total tool calls per user turn (across all LLM iterations).
     * Defaults to 100. Trips a `tool_progress` warning and exits cleanly.
     * See plan/IMPROVEMENT.md P1-3.
     */
    maxToolCallsPerTurn?: number;
    /**
     * Hard cap on the number of times the same tool name can be invoked in a
     * single turn. Catches the "infinite loop on a single tool" failure mode
     * (e.g. tts loop reported as OpenClaw #67744). Defaults to 25.
     */
    maxIdenticalToolCalls?: number;
    maxToolCallsWarnAt?: number; // Soft-warn tier under `maxToolCallsPerTurn`; unset = no warn.
    maxIdenticalToolCallsWarnAt?: number; // Same, under `maxIdenticalToolCalls`.
    /**
     * True loop detection: hard cap on *consecutive* tool calls with the same
     * name AND identical arguments (JSON-stringified), uninterrupted by any
     * different call. Tighter than `maxIdenticalToolCalls` (a frequency cap)
     * because it only trips on the actual loop shape. Defaults to 5.
     */
    maxConsecutiveIdenticalCalls?: number;
    /** Streaming watchdog (ms). An IDLE timer — reset on every chunk at
     *  `agent-loop/stages/stream-step.ts` (`watchdogMs`) — so it bounds silence,
     *  not stream length. `personality.streamingTimeoutMs` overrides it; absent
     *  → `DEFAULT_STREAMING_TIMEOUT_MS` (./agent-loop/streaming-timeout.ts). */
    streamingTimeoutMs?: number;
    /** Lane 3(b)/D20 — small-window mode (wiring-resolved); enables the turn personality's declared `small_window_toolset` narrowing. */
    smallWindow?: boolean;
    runImageWindow?: RunImageWindow; // desktop.context.* default; RunOptions.runImageWindow wins
  };
}

export interface RunOptions extends MemoryPrefetchGate {
  /** Plan 08 D9 — tool-result image aging window (`ageRunImages`); default 3/6. */
  runImageWindow?: RunImageWindow;
  sessionKey?: string;
  personalityId?: string;
  abortSignal?: AbortSignal;
  /** Sampling temperature forwarded to the LLM provider. */
  temperature?: number;
  /** Top-P (nucleus sampling) forwarded to the LLM provider. */
  topP?: number;
  /** Maps to CompletionOptions.maxTokens — separate name to avoid collision with AgentLoop's own maxTokens semantics. */
  maxCompletionTokens?: number;
  /** RNG seed forwarded to providers that support it (e.g. OpenAI-compat). */
  seed?: number;
  /**
   * Identifier surfaced to tools as `ToolContext.agentId`. Delegation tools
   * use this to thread spawn depth (`depth:N`) into child loops so
   * `MAX_SPAWN_DEPTH` can be enforced across recursive sub-agent calls.
   */
  agentId?: string;
  /** Root session key for background-job containment; threaded to ToolContext.rootSessionKey. */
  rootSessionKey?: string;
  /**
   * D22 (pi-delegation plan) — background job id, threaded to ToolContext.jobId
   * verbatim (no fallback, unlike rootSessionKey). Stamped by
   * `BackgroundExecutor.runOne`; absent for foreground turns.
   */
  jobId?: string;
  /** openclaw-9.5 D30 — a parent-review turn's job id → `ToolContext.reviewOfJobId`, verbatim. */
  reviewOfJobId?: string;
  /** plan personality-memory-boundary G1 — `'shared'` withholds private memory; absent = private. Narrowed by the session's sticky stamp (`resolveTurnAudience`, ./agent-loop/audience.ts) → `ToolContext.roomAudience`. */
  roomAudience?: import('@ethosagent/types').TurnAudience;
  /** Plan incognito-sessions D5 — run incognito: stamped sticky (`isIncognitoSession`), `'shared'` for memory, shell kept, no paged compaction, no stored tool args; ignored for a shared caller. The STAMP reaches descendants (`<key>:sub:…`/`:job:…` children are stamped by turn-setup, so readers refuse them); the shell re-admission never does (a child is a shared caller). Pinned in `__tests__/incognito.test.ts`. */
  incognito?: boolean;
  /** Incognito owner turns only: also re-admit `INCOGNITO_READ_READMITTABLE_TOOLS` (read tools, never writes); a caller `toolsetExclude` still wins. Set only by the initiative runner; pinned by `__tests__/incognito-read-readmit.test.ts`. */
  readmitReadTools?: boolean;
  /** Verification round E5 — the caller JUDGED the live room (only the gateway, `Gateway.runTurn`); only then does a private turn on an unstamped channel-shaped session record the judged `'private'` stamp (`sessionAudienceStampFor`, ./chat-audience.ts), so a client-supplied key never turns a pre-upgrade group lane private. Pinned in `__tests__/shared-audience.test.ts`. */
  judgeAudience?: boolean;
  /** Who started this turn → `ToolContext.initiator`, verbatim. Children never inherit it. */
  initiator?: import('@ethosagent/types').TurnInitiator;
  /** plan personality-memory-boundary D8 — a non-owner DM: runs shared for this turn (not persisted) but keeps the sender's own `user:<id>` read (`withPersonalityMemoryWithheld`, ./agent-loop/audience.ts). */
  skipPersonalityMemory?: boolean;
  untrustedOrigin?: boolean; // V2-SEC-2: start tainted (resolveRunDowngrade)
  onUntrustedRead?: () => void; // V2-SEC-2: fires on taint (resolveRunDowngrade)
  /** openclaw-9.5 item 1 — the surface answers `credential_required`; see stages/turn-setup.ts. */
  credentialPrompt?: boolean;
  /** Origin of this run (`platform:chatId` for channel turns). Threaded to `ToolContext.origin`. Generic — not goal-specific. */
  origin?: string;
  a2aDelegation?: { traceId: string; depth: number; reserveOutbound: () => boolean }; // A2A runner sets this servicing an inbound task → `ToolContext.a2aDelegation` (plan §P8).
  /**
   * FW-9 — `steer` busy-input mode. Surfaces (CLI REPL, gateway) push user
   * text here while the agent is mid-turn. AgentLoop drains the sink at the
   * tool seam (onto the tool_results message) and, UBP-001, at text-end (as
   * its own user message, then one more LLM call) — see agent-loop/steer.ts.
   * A steer left in the sink when the turn ends (last allowed iteration, an
   * abort, or one pushed after the final drain) is the surface's to report.
   * Idle steering (no run in flight) falls back to `queue` at the surface.
   */
  steerSink?: SteerSink;
  /** Per-turn inbound attachments from the user message. Persisted as an
   *  `<attachments>` annotation prepended to the user text. Threaded to the
   *  capability resolver via `ToolRegistry.setTurnAttachments()`. */
  attachments?: import('@ethosagent/types').Attachment[];
  /**
   * Override model tier for this run only (from /tier command).
   * Consumed once; does not persist across runs.
   */
  tierOverride?: import('@ethosagent/types').ModelTierName;
  /**
   * Route THIS run to a named model: rung 0 (`run-override`) of `resolveTurnModel`
   * (`./agent-loop/turn-model`), above `modelRouting[<id>]`, the personality's
   * declaration (`tierOverride` picks its role) and the default. Generic: core never
   * learns WHY a surface pinned it (voice does, for latency decision L5).
   */
  modelOverride?: string;
  /** `'room'` relabels the `modelOverride` deviation text ("This room's policy"); routing unchanged. */
  modelOverrideSource?: 'room';
  /** Opaque user id (from IdentityMap). When present, USER.md is read from `user:<userId>` scope. */
  userId?: string;
  dryRun?: boolean;
  dryRunMaxToolCalls?: number;
  /**
   * Override the personality's toolset for this run. Used by cron to exclude
   * the `cron` tool from cron-spawned sessions (recursion guard).
   */
  toolsetOverride?: string[];
  /**
   * Narrow (intersect) the personality toolset for this run — a command's
   * declared `allowedTools` can never escalate beyond the personality allowlist.
   */
  toolsetNarrow?: string[];
  /**
   * Surface-level exclusion — tool names that must neither appear in the tool
   * definitions nor execute. Independent of `toolsetNarrow`: narrow intersects
   * the personality toolset, exclude subtracts unconditionally and defeats
   * `alwaysInclude`. Set by the surface, never by the personality.
   */
  toolsetExclude?: string[];
  /** Override the per-turn tool-call cap for this run only (goal runs raise it; default applies when absent). */
  maxToolCallsPerTurn?: number;
  /** Override the per-tool-name repeat cap for this run only (goal runs raise it; default applies when absent). */
  maxIdenticalToolCalls?: number;
  /** When true, bypass safety-watcher halts for this run (opt-in, dangerous; caps still apply). */
  allowDangerousToolCalls?: boolean;
  /** Set when this turn's text is a transcript of speech (voice V1a, D16). Message-level
   *  only, so `prompt-prefix-stability` holds. See `./voice-origin` (annotation renders
   *  beside the `<attachments>` audio marker), `withSpokenConfirmation` in `@ethosagent/wiring`. */
  voiceOrigin?: VoiceTurnOrigin;
  /** Operator room text, static per lane; rendered as `## This room` after SOUL.md. Pinned by `prompt-prefix-stability.test.ts`. */
  roomPrompt?: string;
  /** Room-pinned skill names (`PromptContext.roomSkills`), static per lane. Pinned by `context-assembly-room.test.ts`. */
  roomSkills?: readonly string[];
}

// ---------------------------------------------------------------------------
// AgentLoop
// ---------------------------------------------------------------------------

export class AgentLoop {
  private readonly llm: LLMProvider;
  private readonly tools: ToolRegistry;
  private readonly personalities: PersonalityRegistry;
  private readonly memory: MemoryProvider;
  private readonly session: SessionStore;
  /** Public so surfaces (web, ACP) can register late-binding hooks they own
   *  without re-running the whole wiring factory. The CLI/TUI register hooks
   *  before construction; web registers an approval hook after createAgentLoop
   *  returns. */
  readonly hooks: HookRegistry;
  private readonly injectors: ContextInjector[];
  private readonly injectorPluginIds: Map<ContextInjector, string>;
  private readonly maxIterations: number;
  private readonly historyLimit: number;
  private readonly platform: string;
  private readonly workingDir: string;
  private readonly resultBudgetChars: number;
  private readonly maxToolCallsPerTurn: number;
  private readonly maxIdenticalToolCalls: number;
  private readonly maxConsecutiveIdenticalCalls: number;
  private readonly toolLoopWarn: NonNullable<AgentLoopConfig['options']>;
  private readonly streamingTimeoutMs: number;
  private readonly smallWindow: boolean;
  private readonly runImageWindow: RunImageWindow;
  private readonly toolLoading?: AgentLoopConfig['toolLoading'];
  private readonly smallWindowResolver?: AgentLoopConfig['smallWindowResolver'];
  private readonly personalityToolExclude?: AgentLoopConfig['personalityToolExclude'];
  private readonly tierRouter?: AgentLoopConfig['tierRouter'];
  private readonly approverDecisionSinks?: AgentLoopConfig['approverDecisionSinks'];
  private readonly usage?: AgentLoopConfig['usage'];
  private readonly toolLlm: LLMProvider; // tools' `ctx.llm`: `llm` metered as `tool_llm` (§5.2)
  private readonly modelResolution: ModelResolutionContext;
  private readonly deviationSeen = new Map<string, true>(); // D17 `once`, per loop
  private readonly rootReachWarned = new Set<string>(); // E3 `once` per personality, per loop
  private readonly logger?: Logger;
  private readonly modelSampling?: AgentLoopConfig['modelSampling'];
  private readonly compaction?: AgentLoopConfig['compaction'];
  private readonly memoryConsolidation?: AgentLoopConfig['memoryConsolidation'];
  private readonly promptBudget?: AgentLoopConfig['promptBudget'];
  private readonly memoryProviders: Map<
    string,
    (options?: Record<string, unknown>) => MemoryProvider | Promise<MemoryProvider>
  >;
  private readonly storage?: Storage;
  private readonly attachmentCache?: import('@ethosagent/types').AttachmentCache;
  private readonly dataDir?: string;
  private readonly privateMemoryRoots?: readonly string[];
  private readonly observability?: AgentLoopObservability;
  /** See AgentLoopConfig.turnAuditors. */
  private readonly turnAuditors?: readonly import('@ethosagent/types').TurnAuditor[];
  private readonly contextEngines: ContextEngineRegistry;
  /** Bridge for the `clarify` tool; undefined when no interactive surface is wired. */
  readonly clarifyBridge?: ClarifyBridge;
  /** Optional request dump store for full LLM request/response recording. */
  private readonly requestDumpStore?: import('@ethosagent/types').RequestDumpStore;
  /** Model-visible ⟺ logged (Phase B) — see AgentLoopConfig.contentStore/contextLog. */
  private readonly contentStore?: ContentStore;
  private readonly contextLog?: ContextLog;
  /** Phase 3 — team id stamped onto ToolContext when loop runs inside a team. */
  private readonly teamId?: string;
  /** Context-engine LLM handle — preferred over engine-constructor injection. */
  private readonly llmHandle?: ContextEngineLLMHandle;
  /** Per-personality MCP tool policy from mcp.yaml (NOT on PersonalityConfig). */
  private readonly mcpPolicy?: import('@ethosagent/types').McpPolicy;
  private readonly documentExtractors?: import('@ethosagent/types').DocumentExtractorRegistry;
  /** v2.2 — Callback to emit per-tool invocation metrics to the diagnostic store. */
  private readonly onToolMetric?: AgentLoopConfig['onToolMetric'];
  /** v2.2 — Pre-turn credential check callback. */
  private readonly credentialCheck?: AgentLoopConfig['credentialCheck'];
  private readonly safety: AgentSafety;
  /** G4 — see `agent-loop/approval-posture.ts`. Latches after its first run. */
  private readonly checkApprovalPosture: () => void;
  /** Per-session accumulated spend in USD. Keyed by sessionKey. Reset via resetSessionCost(). */
  private readonly sessionCosts = new Map<string, number>();
  /** Per-session `think_deeper` count (cap: tier-escalation.ts); reset with `sessionCosts`. */
  private readonly sessionEscalations = new Map<string, number>();
  /** FW-28 — per-session mtime registry. Keyed by sessionKey → (absPath → record). */
  private readonly sessionReadMtimes = new Map<
    string,
    Map<string, { mtimeMs: number; readAtTurn: number }>
  >();

  constructor(config: AgentLoopConfig) {
    this.llm = config.llm;
    this.tools = config.tools ?? new DefaultToolRegistry();
    this.personalities = config.personalities ?? new DefaultPersonalityRegistry();
    this.memory = config.memory ?? new NoopMemoryProvider();
    this.session = config.session ?? new InMemorySessionStore();
    this.hooks = config.hooks ?? new DefaultHookRegistry();
    this.injectors = (config.injectors ?? []).sort((a, b) => b.priority - a.priority);
    this.injectorPluginIds = config.injectorPluginIds ?? new Map();
    this.maxIterations = config.options?.maxIterations ?? 500;
    this.historyLimit = config.options?.historyLimit ?? 200;
    this.platform = config.options?.platform ?? 'cli';
    this.workingDir = config.options?.workingDir ?? process.cwd();
    this.resultBudgetChars = config.options?.resultBudgetChars ?? 80_000;
    this.maxToolCallsPerTurn = config.options?.maxToolCallsPerTurn ?? 1000;
    this.maxIdenticalToolCalls = config.options?.maxIdenticalToolCalls ?? 25;
    this.maxConsecutiveIdenticalCalls = config.options?.maxConsecutiveIdenticalCalls ?? 5;
    this.toolLoopWarn = config.options ?? {};
    this.streamingTimeoutMs = config.options?.streamingTimeoutMs ?? DEFAULT_STREAMING_TIMEOUT_MS;
    this.smallWindow = config.options?.smallWindow ?? false;
    this.runImageWindow = config.options?.runImageWindow ?? DEFAULT_RUN_IMAGE_WINDOW;
    this.toolLoading = config.toolLoading;
    this.smallWindowResolver = config.smallWindowResolver;
    this.personalityToolExclude = config.personalityToolExclude;
    this.tierRouter = config.tierRouter;
    this.approverDecisionSinks = config.approverDecisionSinks;
    if (config.usage) this.usage = config.usage;
    this.toolLlm = meteredFor(config.llm, config.usage, 'tool_llm');
    this.modelResolution = config.modelResolution ?? emptyModelResolution();
    this.modelSampling = config.modelSampling;
    if (config.compaction) this.compaction = config.compaction;
    if (config.memoryConsolidation) this.memoryConsolidation = config.memoryConsolidation;
    if (config.promptBudget) this.promptBudget = config.promptBudget;
    this.memoryProviders = config.memoryProviders ?? new Map();
    if (config.storage) this.storage = config.storage;
    if (config.attachmentCache) this.attachmentCache = config.attachmentCache;
    if (config.dataDir) this.dataDir = config.dataDir;
    if (config.privateMemoryRoots) this.privateMemoryRoots = config.privateMemoryRoots;
    if (config.observability) this.observability = config.observability;
    if (config.turnAuditors) this.turnAuditors = config.turnAuditors;
    if (config.teamId) this.teamId = config.teamId;
    if (config.clarifyBridge) this.clarifyBridge = config.clarifyBridge;
    if (config.requestDumpStore) this.requestDumpStore = config.requestDumpStore;
    if (config.contentStore) this.contentStore = config.contentStore;
    if (config.contextLog) this.contextLog = config.contextLog;
    if (config.mcpPolicy) this.mcpPolicy = config.mcpPolicy;
    if (config.documentExtractors) this.documentExtractors = config.documentExtractors;
    if (config.onToolMetric) this.onToolMetric = config.onToolMetric;
    if (config.credentialCheck) this.credentialCheck = config.credentialCheck;
    this.safety = config.safety;
    this.checkApprovalPosture = createApprovalPostureGuard(this.safety, this.hooks, config.logger);
    if (config.logger) this.logger = config.logger;
    this.contextEngines = config.contextEngines ?? new DefaultContextEngineRegistry();
    if (config.llmHandle) this.llmHandle = config.llmHandle;
  }

  /**
   * Resolve a pending clarify request — called by an interactive surface when
   * the user answers or cancels. Returns what the answer DID: the
   * `ClarifyRespondOutcome` that `ClarifyBridge.respond` (`./clarify/clarify-bridge`)
   * reports on every path. Returning `void` here left the CLI presenter
   * (`apps/ethos/src/commands/chat.ts`) assuming success — the same defect
   * `apps/web-api/src/rpc/clarify.ts` was fixed for. No bridge wired is
   * `unknown_request`, not a resolution: nothing received the answer. Pinned by
   * `./__tests__/agent-loop-respond-clarify.test.ts`.
   */
  async respondToClarify(
    response: import('@ethosagent/types').ClarifyResponse,
  ): Promise<import('./clarify/respond-outcome').ClarifyRespondOutcome> {
    const outcome = await this.clarifyBridge?.respond(response);
    return outcome ?? { resolved: false, reason: 'unknown_request' };
  }

  /** Returns all available tools for inventory display (e.g. TUI splash screen). */
  getAvailableTools(): import('@ethosagent/types').Tool[] {
    return this.tools.getAvailable();
  }

  /** Whether `toolName` passes the personality's base allowlist (agent-loop/tool-permitted.ts). */
  isToolPermitted(toolName: string, personalityId?: string): boolean {
    return isToolPermitted(this.tools, this.resolvePersonality(personalityId), toolName);
  }

  /** Returns all registered personalities for inventory display. */
  getPersonalityIds(): string[] {
    return this.personalities.list().map((p) => p.id);
  }

  /** Returns the budget cap for the given personality (undefined = no cap). */
  getPersonalityBudgetCap(personalityId?: string): number | undefined {
    return this.resolvePersonality(personalityId).budgetCapUsd;
  }

  /** The personality a turn with this id runs as (`resolvePersonality` in turn-setup). */
  resolvePersonality(personalityId?: string): import('@ethosagent/types').PersonalityConfig {
    return resolvePersonality(this.personalities, personalityId);
  }

  /** Returns accumulated session spend in USD (0 if no spend recorded yet). */
  getSessionCost(sessionKey: string): number {
    return this.sessionCosts.get(sessionKey) ?? 0;
  }

  /** Resets the session spend and escalation counters — call after /new or /personality switch. */
  resetSessionCost(sessionKey: string): void {
    this.sessionCosts.delete(sessionKey);
    this.sessionEscalations.delete(sessionKey);
  }

  /** Fold spend incurred OUTSIDE a turn into a session's budget — the realtime
   *  voice tier's per-audio-minute accrual, billed on a socket the browser holds
   *  and keyed on the same lane `agent_consult` runs its turns on, so
   *  `budgetCapUsd` governs the whole call. Non-positive deltas are ignored: a
   *  budget that can be moved backwards is not a budget. */
  addSessionCost(sessionKey: string, usd: number): void {
    if (!Number.isFinite(usd) || usd <= 0) return;
    this.sessionCosts.set(sessionKey, (this.sessionCosts.get(sessionKey) ?? 0) + usd);
  }

  /** Redaction kit + observability for the tool path outside `run()`: the realtime
   *  voice host (extensions/tools-voice/src/realtime-host.ts). A getter, so the
   *  onboarding stand-in (apps/web-api/src/lib/pending-loop.ts) reads `undefined`. */
  get resultRedaction(): ResultRedactionDeps {
    return {
      redaction: this.safety.redaction,
      ...(this.observability ? { observability: this.observability } : {}),
    };
  }

  /** Manual `/compact` — force a compaction outside a turn (delegates to
   *  `compactSession`; the wired summarizer, if any, comes from `llmHandle`). */
  async compact(
    sessionKey: string,
    opts: { instructions?: string; personalityId?: string } = {},
  ): Promise<ManualCompactionResult> {
    const summarizer = this.llmHandle?.summarize;
    const deps: Parameters<typeof compactSession>[0] = {
      session: this.session,
      personalities: this.personalities,
      historyLimit: this.historyLimit,
      historyLimitFor: historyLimitFor(this.deps), // the personality's own (small-window.ts)
      minTailUserMessages: this.compaction?.minTailUserMessages,
      ...(summarizer ? { summarizer } : {}),
      ...(this.observability ? { observability: this.observability } : {}),
    };
    const run = () => compactSession(deps, sessionKey, opts);
    if (!this.usage) return run(); // §5.2 — else a metered summarizer bills this session, uncharged
    return withSessionKeyScope(this.session, sessionKey, this.platform, run);
  }

  /** Dependency bag passed to extracted stage functions. */
  private get deps(): LoopDeps {
    return {
      llm: this.llm,
      tools: this.tools,
      personalities: this.personalities,
      memory: this.memory,
      session: this.session,
      hooks: this.hooks,
      safety: this.safety,
      injectors: this.injectors,
      injectorPluginIds: this.injectorPluginIds,
      maxIterations: this.maxIterations,
      historyLimit: this.historyLimit,
      platform: this.platform,
      workingDir: this.workingDir,
      resultBudgetChars: this.resultBudgetChars,
      maxToolCallsPerTurn: this.maxToolCallsPerTurn,
      maxIdenticalToolCalls: this.maxIdenticalToolCalls,
      maxConsecutiveIdenticalCalls: this.maxConsecutiveIdenticalCalls,
      streamingTimeoutMs: this.streamingTimeoutMs,
      smallWindow: this.smallWindow,
      toolLoading: this.toolLoading,
      smallWindowResolver: this.smallWindowResolver,
      personalityToolExclude: this.personalityToolExclude,
      tierRouter: this.tierRouter,
      modelResolution: this.modelResolution,
      deviationSeen: this.deviationSeen,
      rootReachWarned: this.rootReachWarned,
      ...(this.logger ? { logger: this.logger } : {}),
      compaction: this.compaction,
      memoryConsolidation: this.memoryConsolidation,
      promptBudget: this.promptBudget,
      memoryProviders: this.memoryProviders,
      storage: this.storage,
      attachmentCache: this.attachmentCache,
      dataDir: this.dataDir,
      privateMemoryRoots: this.privateMemoryRoots,
      observability: this.observability,
      contextEngines: this.contextEngines,
      llmHandle: this.llmHandle,
      clarifyBridge: this.clarifyBridge,
      requestDumpStore: this.requestDumpStore,
      teamId: this.teamId,
      mcpPolicy: this.mcpPolicy,
      onToolMetric: this.onToolMetric,
      credentialCheck: this.credentialCheck,
      sessionCosts: this.sessionCosts,
      sessionReadMtimes: this.sessionReadMtimes,
      documentExtractors: this.documentExtractors,
      contentStore: this.contentStore,
      contextLog: this.contextLog,
      usage: this.usage,
    };
  }

  /** Drive one user turn. Callers MUST drain to completion (not stop at `done`):
   *  turn-end maintenance — silent memory flush + auto-compaction — runs AFTER
   *  `done` while the lane is held, so breaking on `done` skips it. */
  async *run(text: string, opts: RunOptions = {}): AsyncGenerator<AgentEvent> {
    // decision-provider-personality §15.3 — site events merge in (agent-loop/turn-decisions.ts).
    const decisions = new TurnDecisions(this.approverDecisionSinks, this.session);
    yield* withDecisionEvents(decisions, this.runTurn(text, opts, decisions));
  }

  private async *runTurn(
    text: string,
    opts: RunOptions,
    decisions: TurnDecisions,
  ): AsyncGenerator<AgentEvent> {
    // Stage 1: Turn setup (session, personality, tier, tools, hooks, credential gate)
    const setupResult = yield* setupTurn(this.deps, text, opts, decisions);
    if (setupResult.kind === 'refused') return;
    const { setup } = setupResult;
    const turnDeps = withSmallWindow(this.deps, setup.smallWindowOverlay); // this turn's small-window decision

    // Stage 2: Context assembly (user msg, history, memory, system prompt, compaction)
    const assembled = yield* assembleContext(turnDeps, setup, text, opts);

    const {
      systemPrompt,
      llmMessages: initialLlmMessages,
      cacheBreakpoints: initialCacheBreakpoints,
      activeSkillFiles,
      baseMessageCount,
      userScopeId,
      compactedThisTurn,
    } = assembled;
    const llmMessages = initialLlmMessages;
    // Phase 3 — mutable so the overflow→compact-and-retry path can re-anchor the
    // prompt cache after it shrinks the in-memory history.
    let cacheBreakpoints = initialCacheBreakpoints;
    const overflowRetry = { iteration: -1 }; // Phase 3 — one compact-and-retry per iteration

    // Destructure setup for loop usage
    const {
      sessionId,
      sessionKey,
      personality,
      workingDir,
      fsReach,
      obsConfig,
      traceId,
      activeTier,
      effectiveModel,
      modelOverride: setupModelOverride,
      providerEntry,
      allowedTools,
      allowedPlugins,
      filterOpts,
      memScopeId,
    } = setup;
    const modelOverride = setupModelOverride;

    // Loop state init (stays in run() — orchestrator's job)
    const abortSignal = opts.abortSignal ?? new AbortController().signal;
    let fullText = '';
    let turnCount = 0;
    const effectiveMaxToolCalls = opts.maxToolCallsPerTurn ?? this.maxToolCallsPerTurn;
    const effectiveMaxIdentical = opts.maxIdenticalToolCalls ?? this.maxIdenticalToolCalls;

    // Tool-call budget tracking — prevents runaway loops (see IMPROVEMENT.md P1-3), counted across
    // a user turn; one mutable object so per-call enforcement shares the SAME counters
    // (agent-loop/stages/per-call-enforcement.ts + agent-loop/budgets.ts).
    const budgetCounters = createTurnBudgetCounters();
    let successfulToolCalls = 0;
    let denialStreak = 0;

    // Dry-run tracking — accumulates across all iterations of a turn.
    const dryRunState = {
      callCount: 0,
      cap: opts.dryRun ? (opts.dryRunMaxToolCalls ?? 5) : Infinity,
      capped: 0,
      plan: [] as DryRunToolPlan[],
    };

    // Ch.3d — post-untrusted-read downgrade: fresh per run() (a new user message), pre-armed
    // when this run is a sub-agent of a tainted one (`resolveRunDowngrade`, V2-SEC-2).
    const { dgEnabled, dgTurns, dgTools, dgRemainingRef } = resolveRunDowngrade(
      personality.safety?.injectionDefense?.postReadDowngrade,
      this.safety.injection,
      opts,
    );

    const tierEscalationRef: TierEscalationRef = { perTurn: 0 };
    const { serverCompaction } = setup; // item 7 (D32) — one compactor per turn

    // Watcher tap. Dangerous mode neutralizes halts for this run (consumer-side).
    const watcherTap = createWatcherTap(this.safety);
    if (opts.allowDangerousToolCalls) watcherTap.getHalt = () => null;
    const getHalt = watcherTap.getHalt;

    // ONE budget check for both callers — the loop's iteration boundary below
    // and the ScriptToolBridge's per-call check — so a script call fails with
    // exactly the message the loop halts with. Reads live values (spend,
    // denial streak) at call time.
    const checkBudgets = () =>
      checkTurnBudgets(
        budgetCounters.totalToolCalls,
        effectiveMaxToolCalls,
        budgetCounters.toolNameCounts,
        effectiveMaxIdentical,
        budgetCounters.identicalStreak,
        this.maxConsecutiveIdenticalCalls,
        { spentUsd: this.sessionCosts.get(sessionKey) ?? 0, capUsd: personality.budgetCapUsd },
        denialStreak,
        this.toolLoopWarn,
      );

    // tools-as-code-api Lane B — per-turn bridge for in-script tool calls.
    // Closes over the turn's allowlist, hook registry, watcher tap, and the
    // SAME budget counters; threaded to tools via ToolContext.scriptTools.
    const scriptToolBridge = new ScriptToolBridge({
      tools: this.tools,
      hooks: this.hooks,
      observability: this.observability,
      sessionId,
      traceId,
      allowedTools,
      allowedPlugins,
      filterOpts,
      watcherTap,
      counters: budgetCounters,
      checkBudgets,
      redaction: this.safety.redaction,
      personality,
      downgrade: {
        state: dgRemainingRef,
        enabled: dgEnabled,
        tools: dgTools,
        turns: dgTurns,
        rejectionMessage: this.safety.injection.downgradeRejectionMessage,
      },
      turnAttachments: opts.attachments,
      ...(this.onToolMetric ? { onToolMetric: this.onToolMetric } : {}),
      denyRules: personality.safety?.denyRules,
      decisions,
    });

    // get/setContext: one store per run(), seen by its batches only (context-store-per-run.test.ts)
    const contextStore = new ContextStore();

    // A1 — this turn's token/cost rollup: filled as each assistant message is
    // persisted, flushed by the finalizer (and by the early exits that skip it).
    const turnUsage = createTurnUsage();

    const steerVision = steerVisionFor(this.llm, modelOverride); // UBP-012
    const endCtx = { sessionId, traceId, steerSink: opts.steerSink, steerVision, abortSignal };
    const overflowDeps = { ...turnDeps, session: this.session, turnUsage };
    const overflowCtx = { ...setup, systemPrompt: systemPrompt ?? '', traceId };

    const streamDeps: StreamStepDeps = {
      llm: this.llm,
      tools: this.tools,
      hooks: this.hooks,
      session: this.session,
      observability: this.observability,
      requestDumpStore: this.requestDumpStore,
      sessionCosts: this.sessionCosts,
      turnUsage,
      streamingTimeoutMs: this.streamingTimeoutMs,
      modelResolution: this.modelResolution,
    };

    for (let iteration = 0; iteration < this.maxIterations; iteration++) {
      if (abortSignal.aborted) {
        await flushTurnUsage(this.session, sessionId, turnUsage, this.observability);
        yield { type: 'error', error: 'Aborted', code: 'aborted' };
        if (traceId) {
          this.observability?.endTrace(traceId, 'aborted');
          this.observability?.flush();
        }
        return;
      }

      // One LLM call's context, read at call time (breakpoints/turnCount change per iteration).
      const stepCtx = () => ({
        sessionId,
        sessionKey,
        personalityId: personality.id,
        personality,
        traceId,
        obsConfig,
        activeTier,
        effectiveModel,
        modelOverride,
        gateWindowTokens: setup.gateWindowTokens,
        providerEntry,
        effort: setup.effort,
        serverCompaction,
        allowedPlugins,
        allowedTools,
        filterOpts,
        toolLoading: setup.toolLoading,
        systemPrompt,
        systemSectionChars: assembled.systemSectionChars,
        compaction: turnDeps.compaction,
        llmMessages,
        cacheBreakpoints,
        abortSignal,
        turnCount,
        watcherTap,
        // §7 — per-call sampling wins; profile defaults fill the gaps.
        opts: applySamplingDefaults(opts, this.modelSampling),
      });

      // Ch.6a — the watcher fired a non-allow decision since the last
      // boundary check. Pause = stop this turn cleanly with a chip the
      // user sees. Terminate = error event + return. force_approval is
      // mapped to pause for v1 until the approval-hook is wired (failing
      // safe is better than silently continuing under the watcher's
      // intent to escalate).
      const halt = getHalt();
      if (halt) {
        if (halt.action === 'terminate') {
          await flushTurnUsage(this.session, sessionId, turnUsage, this.observability);
          yield {
            type: 'error',
            error: `Watcher: ${halt.reason}`,
            code: `watcher_${halt.rule}`,
          };
          if (traceId) {
            this.observability?.endTrace(traceId, 'aborted');
            this.observability?.flush();
          }
          return;
        }
        yield {
          type: 'tool_progress',
          toolName: '_watcher',
          message: `⚠ ${halt.rule}: ${halt.reason}`,
          audience: 'user',
        };
        yield { type: 'halt', kind: 'watcher', rule: halt.rule, message: halt.reason };
        // D48 — a pause still ends with a reply (agent-loop/stages/watcher-pause.ts).
        const reply = yield* replyAfterWatcherPause(streamDeps, stepCtx(), halt, tierEscalationRef);
        if (reply.fatal) return;
        fullText += reply.textDelta;
        turnCount += reply.turns;
        break;
      }

      // Budget guard — tool-call / per-tool repeat / session cost / denial streak,
      // plus the soft-warn tier below them. Prior tool_results are in llmMessages,
      // so breaking keeps the history valid.
      if (yield* budgetGuardEvents(checkBudgets(), budgetCounters)) break;

      // D9 — in place: stages and cache breakpoints hold this array.
      const aged = ageRunImages(llmMessages, opts.runImageWindow ?? this.runImageWindow);
      if (aged !== llmMessages) llmMessages.splice(0, llmMessages.length, ...aged);

      // Stage: Stream one LLM call
      const stepResult = yield* streamStep(streamDeps, stepCtx(), tierEscalationRef);

      // Phase 3 / UBP-021 — compact-and-retry a context overflow (stages/overflow-recovery.ts).
      if (stepResult.outcome === 'overflow') {
        const recover = { ...overflowCtx, llmMessages, iteration, lastRetry: overflowRetry };
        if (!(yield* recoverFromOverflow(overflowDeps, recover, stepResult.error))) return;
        cacheBreakpoints = undefined; // history reshaped — drop stale breakpoints
        iteration--; // retry this iteration with the shrunk history
        continue;
      }

      if (stepResult.outcome === 'fatal') {
        await flushTurnUsage(this.session, sessionId, turnUsage, this.observability);
        return;
      }

      fullText += stepResult.fullTextDelta;
      turnCount++;

      // Update budget counters — these gate the NEXT iteration's LLM call.
      if (stepResult.outcome === 'tool-calls') {
        for (const tc of stepResult.completedToolCalls) {
          recordToolCallForBudgets(budgetCounters, tc.toolName, tc.args);
        }
      }

      if (stepResult.outcome === 'text-end') {
        const last = iteration + 1 >= this.maxIterations; // UBP-001/020/033, stages/text-end.ts
        const end = yield* settleTextEnd(
          streamDeps,
          stepResult,
          { ...endCtx, llmMessages, fullText, toolCalls: budgetCounters.totalToolCalls },
          last,
        );
        if (end.next === 'return') return;
        fullText = end.fullText;
        if (end.next === 'break') break;
        continue;
      }

      const { completedToolCalls } = stepResult;
      const usageSink = stepResult.usageSink;

      // Aborted after the tool_use blocks streamed: the iteration-top check would
      // only see it after processTools ran them (see persistAbortedToolCalls).
      if (abortSignal.aborted) {
        await persistAbortedToolCalls(this.session, sessionId, traceId, completedToolCalls);
        await flushTurnUsage(this.session, sessionId, turnUsage, this.observability);
        yield { type: 'error', error: 'Aborted', code: 'aborted' };
        if (traceId) {
          this.observability?.endTrace(traceId, 'aborted');
          this.observability?.flush();
        }
        return;
      }

      // G4 — the first tool dispatch is where the posture has to hold: every
      // surface's hooks are registered by now and nothing has executed yet.
      this.checkApprovalPosture();

      // Stage: Tool processing (pre-flight hooks, execution, result collection)
      const toolResult = yield* processTools(
        {
          tools: this.tools,
          hooks: this.hooks,
          session: this.session,
          safety: this.safety,
          observability: this.observability,
          mcpPolicy: this.mcpPolicy,
          onToolMetric: this.onToolMetric,
          sessionCosts: this.sessionCosts,
          sessionEscalations: this.sessionEscalations,
          turnUsage,
          storage: this.storage,
          dataDir: this.dataDir,
          platform: this.platform,
          resultBudgetChars: turnDeps.resultBudgetChars,
          teamId: this.teamId,
          sessionReadMtimes: this.sessionReadMtimes,
          llm: this.toolLlm,
        },
        {
          completedToolCalls,
          sessionId,
          sessionKey,
          personality,
          workingDir,
          fsReach,
          traceId,
          obsConfig,
          effectiveModel,
          providerEntry,
          allowedTools,
          allowedPlugins,
          filterOpts,
          toolLoading: setup.toolLoading,
          llmMessages,
          abortSignal,
          turnCount,
          baseMessageCount,
          memScopeId,
          userScopeId,
          watcherTap,
          usageSink,
          scriptToolBridge,
          contextStore,
          decisions,
          charges: setup.charges,
          dgEnabled,
          dgRemaining: dgRemainingRef,
          dgTools,
          dgTurns,
          dryRun: opts.dryRun ?? false,
          dryRunState,
          tierEscalationRef,
          steerSink: opts.steerSink,
          steerVision,
          ...(opts.voiceOrigin ? { voiceOrigin: opts.voiceOrigin } : {}),
          opts: {
            agentId: opts.agentId,
            rootSessionKey: opts.rootSessionKey,
            jobId: opts.jobId,
            ...(opts.reviewOfJobId !== undefined ? { reviewOfJobId: opts.reviewOfJobId } : {}),
            roomAudience: setup.roomAudience,
            ...(opts.initiator !== undefined ? { initiator: opts.initiator } : {}),
            origin: opts.origin,
            attachments: opts.attachments,
            dryRun: opts.dryRun,
            userId: opts.userId,
            ...(opts.a2aDelegation ? { a2aDelegation: opts.a2aDelegation } : {}),
          },
        },
      );

      if (toolResult.kind === 'return-direct') {
        fullText = toolResult.text;
        await flushTurnUsage(this.session, sessionId, turnUsage, this.observability);
        return;
      }

      successfulToolCalls += toolResult.successCount;
      denialStreak = updateDenialStreak(denialStreak, toolResult);
    }

    // Steps 10–12: finalize turn (usage, hooks, trace, done event)
    yield* finalizeTurn(this.session, this.hooks, this.observability, {
      sessionId,
      traceId,
      personalityId: personality.id,
      allowedPlugins,
      fullText,
      turnCount,
      successfulToolCalls,
      totalToolCalls: budgetCounters.totalToolCalls,
      toolNames: [...budgetCounters.toolNameCounts.keys()],
      initialPrompt: text,
      activeSkillFiles,
      dryRunPlan: dryRunState.plan,
      dryRunCapped: dryRunState.capped,
      isDryRun: opts.dryRun ?? false,
      turnUsage,
      ...(this.turnAuditors ? { turnAuditors: this.turnAuditors } : {}),
    });

    // Phase 3 — turn-end maintenance (opt-in flush at 70%, auto-compaction at 80%, default on).
    // Runs AFTER `done`, so only a consumer that drains the iterator gets it, and it races
    // no inbound turn only while that consumer holds the lane — the gateway does (`Gateway.runTurn`; extensions/gateway/src/__tests__/turn-tail.test.ts).
    const turnEndExtras = {
      userScopeId,
      compactedThisTurn,
      abortSignal,
      contextStore,
      rootSessionKey: opts.rootSessionKey ?? sessionKey,
      ...(opts.initiator !== undefined ? { initiator: opts.initiator } : {}),
      untrustedSeen: dgRemainingRef.untrustedSeen === true, // V2-SEC-2: no tainted flush
      systemPrompt: systemPrompt ?? '',
      maxCompletionTokens: opts.maxCompletionTokens, // dropped when undefined (buildTurnEndCtx)
    };
    yield* maybeConsolidateAtTurnEnd(turnDeps, buildTurnEndCtx(setup, turnEndExtras));
  }

  /**
   * Direct LLM call — bypasses session, personality, tools, and memory.
   * Intended for lightweight internal uses such as the debug assistant.
   */
  completeDirect(
    messages: import('@ethosagent/types').Message[],
    opts: {
      system?: string;
      maxTokens?: number;
      abortSignal?: AbortSignal;
      usage?: { kind: UsageSourceKind; attribution?: UsageAttribution }; // meter as `kind` (§5.2)
    } = {},
  ): AsyncIterable<import('@ethosagent/types').CompletionChunk> {
    const { usage } = opts;
    const llm = usage ? meteredFor(this.llm, this.usage, usage.kind, usage.attribution) : this.llm;
    return llm.complete(messages, [], {
      system: opts.system,
      maxTokens: opts.maxTokens,
      abortSignal: opts.abortSignal,
    });
  }
}
