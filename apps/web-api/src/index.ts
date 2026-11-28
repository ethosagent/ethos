import { join } from 'node:path';
import { SessionStreamBuffer } from '@ethosagent/agent-bridge';
import { AgentMesh, defaultRegistryPath } from '@ethosagent/agent-mesh';
import { parseConfigYaml, resolveSecretRef, type VoiceBargeInTuning } from '@ethosagent/config';
import {
  type AgentLoop,
  clarifyUnresolvedMessage,
  privateChatSetFrom,
  satelliteLaneKey,
} from '@ethosagent/core';
import type { CronScheduler } from '@ethosagent/cron';
import {
  DashboardRefreshScheduler,
  DashboardStore,
  DashboardsService,
} from '@ethosagent/dashboard';
import { ConsoleLogger } from '@ethosagent/logger';
import type { FilePersonalityRegistry } from '@ethosagent/personalities';
import { SQLiteCardStore } from '@ethosagent/session-cards';
import { type SkillsInjector, SkillsLibrary } from '@ethosagent/skills';
import { FileSecretsResolver, FsStorage } from '@ethosagent/storage-fs';
import { McpJsonStore, type McpManager } from '@ethosagent/tools-mcp';
import { buildDashboardTools } from '@ethosagent/tools-ui';
import {
  type BackgroundJob,
  EthosError,
  type JobRunnerRegistry,
  type JobStore,
  type RunUpdateDigest,
  type SecretsResolver,
  type SessionStore,
  type Storage,
} from '@ethosagent/types';
import type { ActivityEvent, SseEvent } from '@ethosagent/web-contracts';
import {
  APPROVAL_SURFACE_ALWAYS_ASK,
  type CreateAgentLoopResult,
  createLearningInbox,
  createWorldChangesSource,
  DisposerStack,
  type FunnelTracker,
  hardlineReason,
  type IdentityMap,
  installCatalogPlugin,
  installCatalogSkill,
  type MemoryBundle,
  notPermittedRefusal,
  type ReplayAndResolveResult,
} from '@ethosagent/wiring';
import type { NodeHub } from '@ethosagent/wiring/nodes';
import type { Hono } from 'hono';
import {
  createTakeoverSocket,
  type TakeoverSessionRegistry,
  type TakeoverSocket,
} from './browser/takeover-socket';
import type { DesktopViewRegistry } from './desktop/registry';
import { createDesktopVncSocket, type DesktopVncSocket } from './desktop/vnc-socket';
import { formatRunHandBack } from './features/chat/handback';
import { resolveJobSessionId } from './features/chat/job-session';
import { ChatRepository } from './features/chat/repository';
import { type ChatDefaults, ChatService } from './features/chat/service';
import { runOnLoop, type TeamLoopHandle, TeamLoopRegistry } from './features/chat/team-loops';
import { CompletionsRepository } from './features/completions/repository';
import { CompletionsService } from './features/completions/service';
import { DebugService } from './features/debug/service';
import { SessionsRepository } from './features/sessions/repository';
import { SessionsService } from './features/sessions/service';
import { buildShareFeature } from './features/share/wire';
import { builtinRouteModules } from './lib/builtin-route-modules';
import { buildInitiativesService } from './lib/initiatives-service';
import { lateDelegate, lateFn } from './lib/late-slot';
import { createPendingLoop } from './lib/pending-loop';
import { buildPlatformServices } from './lib/platform-services';
import { AUTH_COOKIE } from './middleware/auth';
import type { ApiKeyAdminStore } from './middleware/bearer-auth';
import { createCookieVerifier } from './middleware/cookie-verifier';
import { createNodeLane } from './node/node-lane';
import type { NodeSocket } from './node/node-socket';
import { createPassiveMcpManager, createPassiveScheduler } from './passive-stubs';
import { AllowlistRepository } from './repositories/allowlist.repository';
import {
  ConfigRepository,
  parseRealtimeRoster,
  parseSttRoster,
  parseTtsRoster,
  parseWakeRouting,
} from './repositories/config.repository';
import { EvolverRepository } from './repositories/evolver.repository';
import { LeaseRepository } from './repositories/lease.repository';
import { WebAdminRepository } from './repositories/web-admin.repository';
import { WebSessionStore } from './repositories/web-session.store';
import { resolveWebTokenEnv, WebTokenRepository } from './repositories/web-token.repository';
import { createRoutes } from './routes';
import type { RouteModule } from './routes/route-module';
import { type AmendmentReader, AmendmentsService } from './services/amendments.service';
import { ApiKeysService } from './services/api-keys.service';
import { createWebApprovalHook, type DangerPredicate } from './services/approval-hook';
import { type ApprovalObservability, ApprovalsService } from './services/approvals.service';
import { BackupService } from './services/backup.service';
import { CallsService } from './services/calls.service';
import { CatalogService, catalogSkillInstalled } from './services/catalog.service';
import { ConfigService, readLegacyBrowserBargeInTuning } from './services/config.service';
import { CredentialsService } from './services/credentials.service';
import { CronService } from './services/cron.service';
import { createLiveDeliveryTargetWorld } from './services/cron-delivery-targets';
import { DecisionsService } from './services/decisions.service';
import { DeliveriesService } from './services/deliveries.service';
import { DesktopService } from './services/desktop.service';
import { DigestService } from './services/digest.service';
import { createDiscoveredChatStore } from './services/discovered-chats';
import { DocumentsService } from './services/documents.service';
import { EvolverService } from './services/evolver.service';
import { ExecutionService } from './services/execution.service';
import { type GoalsBackend, GoalsService } from './services/goals.service';
import { KanbanService } from './services/kanban.service';
import { KeysService } from './services/keys.service';
import { LabService } from './services/lab.service';
import { LearningService } from './services/learning.service';
import { McpService } from './services/mcp.service';
import { MemoryService } from './services/memory.service';
import { MeshService } from './services/mesh.service';
import { ModelRegistryService } from './services/model-registry.service';
import { NamedSecretsService } from './services/named-secrets.service';
import { ObservedChatsService } from './services/observed-chats.service';
import { OnboardingService } from './services/onboarding.service';
import { OutboxService } from './services/outbox.service';
import { PersonalitiesService } from './services/personalities.service';
import { PluginsService } from './services/plugins.service';
import { createLiveChannelSetupWorld } from './services/recipe-channel-setup';
import { RecipesService } from './services/recipes.service';
import { SkillsService } from './services/skills.service';
import { SystemEventBus } from './services/system-event-bus';
import { TasksService } from './services/tasks.service';
import { TeamsService } from './services/teams.service';
import { ToolSettingsService } from './services/tool-settings.service';
import { UsageService } from './services/usage.service';
import { VoiceService } from './services/voice.service';
import { VoiceLaneModeService } from './services/voice-lane-mode.service';
import { WakeRoutesService } from './services/wake-routes.service';
import { type WorldsRuntime, WorldsService } from './services/worlds.service';
import { createBrowserVoiceSessionOpener } from './voice/browser-voice-session';
import { withImplicitWakeRoutes } from './voice/implicit-wake-routes';
import { createRealtimeControlDeps } from './voice/realtime-control-deps';
import { createRealtimeSurface } from './voice/realtime-surface';
import type { SatelliteObservability } from './voice/satellite-lane';
import { SatelliteRegistry } from './voice/satellite-registry';
import { createSatelliteSocket, type SatelliteSocket } from './voice/satellite-socket';
import { createVoiceSocket, readCookie, type VoiceSocket } from './voice/voice-socket';
import { isPrivilegedPersonality } from './voice/wake-privilege';

// Public entry for `@ethosagent/web-api`. Boot code (`apps/ethos/src/commands/
// serve.ts`) builds the dependencies it has lying around — a `SessionStore`,
// the agent loop, the personality registry, the data dir — and hands them to
// `createWebApi`. The package wires the layered service container internally
// and returns a Hono app the boot script can `serve()`.

export interface CreateWebApiOptions {
  /** Where `~/.ethos/web-token` lives (and, transitively, all other state). */
  dataDir: string;
  /** SQLite-backed session store, already initialised. Shared with ACP /
   *  gateway so the same DB rows back every surface. */
  sessionStore: SessionStore;
  /** Phase E of plan/phases/model-visible-logged.md — when provided, session
   *  fork copies the source's context events onto the child (D9) so
   *  resolveContextAt on the fork still reproduces what the parent saw.
   *  Optional: absent in onboarding/stub mode and in tests that don't need it —
   *  fork() then silently skips the copy (today's behavior). */
  contextLog?: import('./features/sessions/repository').ForkableContextLog;
  /** Lazy LLM factory for governed-learning drafts (Living Soul Expression
   *  evolution, Soul split). Omitted in onboarding mode — those RPCs then
   *  return NOT_CONFIGURED. */
  personalitiesLlm?: () => Promise<import('@ethosagent/types').LLMProvider>;
  /**
   * The memory surfaces for the CONFIGURED backend (F04): the editor handle,
   * Timeline history, restore handle, and approve queue. Hosts forward
   * `CreateAgentLoopResult.memoryBundle` (or `createMemoryBundle` when no loop
   * exists yet), so an editor write lands where the agent reads — `memory:
   * vault` edits the vault, and a backend with no file editor (`vector`) is
   * refused by MemoryService rather than edited at `dataDir`.
   */
  memoryBundle: MemoryBundle;
  /** Identity map for resolving platform users to opaque userIds.
   *  Optional — when omitted, `memory.listUsers` returns empty. */
  identityMap?: IdentityMap;
  /** Agent loop the chat surface drives. Must already be wired with tools,
   *  hooks, providers etc. (typically via `@ethosagent/wiring`). When omitted
   *  (onboarding: `ethos serve` with no config.yaml), every service runs on a
   *  stand-in (`createPendingLoop`, lib/pending-loop.ts) that delegates to the
   *  loop the host later hands `bindAgentLoop`, and nothing is registered on
   *  any loop until then. Pinned by __tests__/onboarding-bind-loop.test.ts. */
  agentLoop?: AgentLoop;
  /**
   * Onboarding only (no `agentLoop`): called when a turn arrives and no loop is
   * bound yet. The host boots the real loop and binds it with `bindAgentLoop`
   * before resolving; resolving without binding (setup still missing) gives the
   * turn a SETUP_REQUIRED error.
   */
  bootAgentLoop?: () => Promise<unknown>;
  /**
   * Team-scoped loop factory (plan/phases/teams-as-a-scope.md D4, §9). The
   * composition root builds one loop per team on demand — `ethos serve` hands
   * in `createTeamAgentLoop` — so a chat turn for a personality that belongs
   * to a team runs with that team's board, memory, role gate and `ctx.teamId`.
   * Absent → every turn runs on `agentLoop`, as before.
   */
  createTeamLoop?: (teamName: string) => Promise<TeamLoopHandle>;
  /** The team `agentLoop` already runs as (`ethos serve --team <name>`); its
   *  members stay on `agentLoop` rather than getting a second loop. */
  mainLoopTeam?: string;
  /** Goal store + executor pair from `createAgentLoop` (`CreateAgentLoopResult.goals`),
   *  so web-created goals execute on the same runner and store as the CLI/gateway
   *  path. Borrowed, never disposed here. Absent → goal reads are empty and
   *  create/resume are refused (`GoalsService.requireExecution`). */
  goals?: GoalsBackend;
  /** Durable background-job store from wiring's CreateAgentLoopResult. Backs the
   *  Tasks surface (list/get/cancel). Absent when background delegation is
   *  disabled — the tasks RPC degrades to empty reads. */
  jobStore?: JobStore;
  /**
   * Resolved job runners from wiring, so the Tasks detail RPC can ask the runner
   * that executed a row for its own detail-grid rows (`JobRunner.describe`,
   * pi-delegation D18). Absent → the grid renders its 12 shared rows and nothing
   * else, which is a valid card.
   */
  jobRunners?: JobRunnerRegistry;
  /**
   * Steer/stop/tail seam from wiring (`CreateAgentLoopResult.jobControl`). Absent
   * → `tasks.steer` and `tasks.events` answer 503 and `tasks.cancel` writes the
   * cancel request directly.
   */
  jobControl?: CreateAgentLoopResult['jobControl'];
  /**
   * Subscribe to the executor's coalesced run digest (pi-delegation G9/D11/D20).
   * Wired by the surface that owns the `BackgroundExecutor`. Each digest is
   * routed to its PARENT session's SSE stream as a `run.update` push event —
   * without it a run card renders once and freezes, because the run's own events
   * fire on `childSessionKey`, which nobody watching the parent chat subscribes
   * to. Absent → no digest, and the card is fed by polling nothing. Returns the
   * unsubscribe, which `dispose()` runs — the executor outlives this surface.
   */
  subscribeRunUpdates?: (handler: (update: RunUpdateDigest) => void) => () => void;
  /**
   * Subscribe to terminal job transitions (`BackgroundExecutor.onComplete`) so
   * the run's result lands as a message in the parent conversation, from Ethos
   * (§4.9/D27). Deliberately the EXISTING complete path — not a new bus.
   * Returns the unsubscribe, which `dispose()` runs.
   */
  subscribeJobComplete?: (handler: (job: BackgroundJob) => void) => () => void;
  /** Personality registry — shared with the loop so hot-reloads (mtime cache)
   *  reach both surfaces. Must be a `FilePersonalityRegistry` so the web-api's
   *  Personalities tab can drive its CRUD methods (create / update / delete /
   *  duplicate). Construct via `createPersonalityRegistry({ userPersonalitiesDir })`
   *  to enable the writable user directory. */
  personalities: FilePersonalityRegistry;
  /** Loop-registry refresh from wiring's `CreateAgentLoopResult`. When present,
   *  the chat + completions services await it before a turn so a hot-dropped or
   *  edited personality resolves against the loop's registry without a restart.
   *  The Personalities-tab service refreshes `personalities` (this process's
   *  web-api registry) on its own from disk. Absent → no refresh. */
  refreshPersonalities?: () => Promise<void>;
  /** The live `SkillsInjector` from wiring's `CreateAgentLoopResult`. Backs
   *  `personalities.renderers` — the derivation of a personality's declared
   *  renderer capabilities from its resolved skill set. Reusing the loop's
   *  instance (rather than constructing a second one) keeps one scanner and one
   *  mtime cache per process. Absent → `personalities.renderers` returns `[]`
   *  and every fenced block stays a code block. */
  skillsInjector?: SkillsInjector;
  /** Provider/model defaults stamped on web-created session rows. */
  chatDefaults: ChatDefaults;
  /** Origins to accept for cross-origin (CSRF) state-changing requests.
   *  Empty / unset = localhost only. */
  allowedOrigins?: string[];
  /**
   * Browser sessions under human takeover that live in THIS process (B3).
   *
   * Injected, not imported: `apps/web-api` does not depend on
   * `@ethosagent/tools-browser`, and — the part that actually matters — a turn
   * hosted by `ethos gateway` opened its Chromium in a different process, which
   * no socket in this one can reach. Absent → `GET /browser/takeover/ws` still
   * mounts and still refuses every lane with `session_unavailable` and a
   * sentence saying why, which is the honest answer. Handing back from the
   * chat card works either way.
   */
  browserTakeoverSessions?: TakeoverSessionRegistry;
  /**
   * Desktops (plan 08 computer use) owned by THIS process: the session manager's view registry,
   * injected for the same reason as `browserTakeoverSessions`. A desktop started by `ethos
   * gateway` lives in another process, and no socket here can reach it. Absent → `GET
   * /desktop/vnc/ws` still mounts and refuses every lane with `session_unavailable` and a
   * sentence, and `desktop.*` answers the same way.
   */
  desktopSessions?: DesktopViewRegistry;
  /** Set `secure` on the auth cookie. Off by default; flip on for non-loopback bind. */
  secureCookie?: boolean;
  /** Honor `X-Forwarded-For` for rate-limit bucketing. Only enable behind a
   *  trusted reverse proxy — otherwise clients spoof the header (WEB-006).
   *  Default false. */
  trustProxy?: boolean;
  /**
   * Decides which tool calls require an explicit user approval. When
   * unset, no approvals are demanded — every tool call passes through
   * (recommended only for tests). Boot code typically passes
   * `createDangerPredicate()` from `@ethosagent/wiring`.
   */
  dangerPredicate?: DangerPredicate;
  /**
   * Sink for the safety audit trail behind `ethos audit decisions` — every
   * approval, denial and allowlist auto-allow is recorded through it. Boot
   * code passes wiring's `EthosObservability`. Omitted (tests) → no rows.
   */
  approvalObservability?: ApprovalObservability;
  /**
   * On-demand replay for the `learning.replay` RPC (plan
   * `trust-before-reach.md` Part 4, L-D9). Boot code passes a replayer built
   * from the same config the production loop is (`createLearningReplayer`),
   * and passes nothing when `learningReplay.enabled` is false. Absent →
   * `learning.replay` fails `REPLAY_UNAVAILABLE`; every other learning
   * procedure still works.
   */
  learningReplay?: (candidateId: string) => Promise<ReplayAndResolveResult>;
  /**
   * The loop's self-amendment service (`CreateAgentLoopResult.amendments`,
   * plan personality-memory-boundary G2), narrowed to its reads: the web is
   * read-only in v1 (D30), so `apply`/`decline`/`rollback` never reach this
   * process's surface. Every host that has a loop passes it — `ethos serve`,
   * `ethos boot` (both via `buildServeWebApi`) and the desktop app; onboarding
   * mode installs it later through `bindAgentLoop`. Absent → `amendments.*`
   * answer `NOT_CONFIGURED`.
   */
  amendments?: AmendmentReader;
  /** The loop's initiative enablement cache; see lib/initiatives-service.ts. */
  initiativeEnablement?: Pick<import('@ethosagent/wiring').InitiativeEnablement, 'reload'>;
  /**
   * Auto-deny window for a pending approval, in ms. Omitted → the
   * `ApprovalsService` default (10 minutes); `0` disables the timeout so a
   * call waits forever. Boot code sources it from `config.approvalTimeoutMs`.
   */
  approvalTimeoutMs?: number;
  /**
   * Sink for wake-satellite lane events (`satellite.*`) — today, the turn that
   * ran without speaking because the node declared no loudspeaker. Boot code
   * passes wiring's `EthosObservability`. Omitted (tests) → no rows.
   */
  satelliteObservability?: SatelliteObservability;
  /**
   * Absolute path to the built `apps/web/dist` SPA. When set, the same
   * Hono app serves the client at `/*`. Omit in dev — Vite handles
   * static + HMR at :5173 and proxies API calls back here.
   */
  webDist?: string;
  /**
   * CronScheduler instance for the cron tab. Boot code constructs and
   * `start()`s it; the web-api just calls list/create/run/etc. on the
   * shared instance. Omit when cron isn't part of this deployment —
   * `cron.list` returns an empty array gracefully.
   */
  cronScheduler?: CronScheduler;
  /**
   * Storage backend used by services that read ~/.ethos/ directly
   * (currently the MCP-config side of plugins.list). Defaults to FsStorage.
   */
  storage?: Storage;
  /** Optional attachment cache for persisting inbound file attachments to disk. */
  attachmentCache?: import('@ethosagent/types').AttachmentCache;
  /** STT provider registry for voice transcription. */
  sttProviderRegistry?: import('@ethosagent/types').SttProviderRegistry;
  /** Realtime (speech-to-speech) registry — backs `voice.realtimeToken`. */
  realtimeProviderRegistry?: import('@ethosagent/types').RealtimeVoiceProviderRegistry;
  /** Boot snapshot of `voice.realtime.providers.*`; live config wins over it. */
  realtimeRoster?: Record<string, import('@ethosagent/types').RealtimeProviderEntry>;
  /** Boot snapshot of `voice.realtime.default`. */
  realtimeDefault?: string;
  /** Boot snapshot of `voice.tier`. */
  voiceTier?: 'pipeline' | 'realtime';
  /**
   * Boot snapshot of `voice.defaultMode` — where a conversation with no
   * explicit mode starts. Reported by `voice.laneMode.get` as `default` so the
   * chat header can say "inheriting" rather than showing an invented choice.
   * Absent → `mirror_inbound`, the same fallback the gateway takes.
   */
  voiceDefaultMode?: import('@ethosagent/types').VoiceMode;
  /**
   * Boot snapshot of `voice.realtime.sessionBudgetUsd` — the cap on ONE
   * realtime call. Live config still wins; this is what keeps the cap alive on
   * a surface with no live-config read, which used to be silently uncapped.
   */
  realtimeSessionBudgetUsd?: number;
  /**
   * The deployment's voice span writer (`VoiceStack.spans`). Realtime turns
   * record their per-turn latency into it, so both tiers' spans land in one
   * buffer and one sink. Omit → realtime turns write no spans.
   */
  voiceSpans?: import('@ethosagent/voice-session').VoiceSpanRecorder;
  /**
   * The deployment's voice stack (`@ethosagent/wiring`'s `buildVoiceStack()`
   * result). Its `createSession()` is what the browser PIPELINE lane's
   * `VoiceSession` is built from — the same factory the SIP/LiveKit lanes
   * use. Absent (no `voice.*` configured) → the pipeline lane still
   * handshakes but refuses `audio` frames with a clear error instead of
   * silently doing nothing; realtime-tier calls are unaffected either way.
   */
  voiceStack?: import('@ethosagent/wiring').VoiceStack;
  /** Name of the STT provider (from auxiliary.asr.provider). */
  sttProviderName?: string;
  /** Config dict for the STT provider factory. */
  sttProviderConfig?: Record<string, unknown>;
  /**
   * Named STT roster (`voice.stt.providers.*`), keyed by the operator's label.
   * A personality's `voice.stt_provider` picks one; an absent or unknown name
   * falls back to the `sttProviderName`/`sttProviderConfig` default above.
   */
  sttRoster?: Readonly<Record<string, import('@ethosagent/types').SttProviderEntry>>;
  /** TTS provider registry for voice synthesis. */
  ttsProviderRegistry?: import('@ethosagent/types').TtsProviderRegistry;
  /** Name of the TTS provider (from auxiliary.tts.provider). */
  ttsProviderName?: string;
  /** Config dict for the TTS provider factory. */
  ttsProviderConfig?: Record<string, unknown>;
  /**
   * Named TTS roster (`voice.tts.providers.*`), keyed by the operator's label.
   * A personality's `voice.tts_provider` picks one; an absent or unknown name
   * falls back to the `ttsProviderName`/`ttsProviderConfig` default above.
   */
  ttsRoster?: Readonly<Record<string, import('@ethosagent/types').TtsProviderEntry>>;
  /**
   * Local-only voice-egress allowlist (`voice.trustedPlugins`). Passed through
   * to VoiceService so a non-local provider selected here — including one
   * chosen live in Settings — is refused before any audio leaves the machine.
   * Undefined leaves the gate off.
   */
  trustedVoicePlugins?: ReadonlySet<string>;
  /**
   * Secret-backed file resolver under `<dataDir>/secrets/`. Used by the
   * Communications tab to write Telegram / Slack / Discord / email
   * tokens through `${secrets:<ref>}` indirection — so secrets land in
   * `~/.ethos/secrets/` (the canonical location the CLI's setup wizard
   * also uses), not as plaintext inside `~/.ethos/config.yaml`.
   * Defaults to a FileSecretsResolver rooted at `<dataDir>/secrets`.
   */
  secrets?: SecretsResolver;
  /**
   * Bearer-token store backing the OpenAI-compat `/v1/*` surface and the
   * `/rpc/*` dual-auth path (cookie OR bearer). When omitted, `/v1/*` is
   * not mounted and `/rpc/*` uses cookie-only auth. Boot code typically
   * constructs `SqliteApiKeyStore` (from `@ethosagent/session-sqlite`)
   * against the same `sessions.db` file the session store uses.
   */
  apiKeys?: ApiKeyAdminStore;
  /** Laptop tool nodes (plan laptop-tool-node D2). Requires `apiKeys`; absent → no /node routes. */
  nodes?: { hub: NodeHub };
  /**
   * Returns currently registered team names for `GET /v1/models`. Boot
   * code typically scans `<dataDir>/teams/*.yaml`. When omitted, the
   * models list reports only personalities + `ethos-default`.
   */
  listTeams?: () => Promise<string[]>;
  /**
   * SQLite-backed idempotency cache for `POST /v1/chat/completions`. When
   * provided, a request carrying an `Idempotency-Key` header is cached and
   * replayed on retry instead of re-driving the agent loop. Boot code
   * typically constructs `IdempotencyStore` against the same `sessions.db`
   * file the session store uses. Omitted → no idempotency support.
   */
  idempotencyStore?: import('./stores/idempotency-store').IdempotencyStore;
  /**
   * Comma-separated CORS origins or `*` for the `/v1/*` OpenAI-compat
   * surface. Defaults to the `ETHOS_API_CORS_ORIGINS` env var when unset.
   */
  corsOrigins?: string;
  /** Optional title generation function. When provided, ChatService auto-titles new sessions after the first turn. */
  titleFn?: (systemPrompt: string, userMessage: string) => Promise<string>;
  /** Called on every completed chat turn — boot code wires the W4.1 funnel tracker here. */
  onTurnDone?: () => void;
  /** Tool registry for the tools.catalog RPC. */
  toolRegistry?: import('@ethosagent/types').ToolRegistry;
  /**
   * The LOOP's execution-backend registry (`infra.executionBackends` from
   * `buildInfrastructure`). Backs Settings › Execution's `Test connection` and
   * the admin panel's backend row.
   *
   * It must be the loop's own registry, not a fresh one: the registry memoises
   * its instances, so `get('ssh')` on it IS the backend `compose-tools`
   * resolved for the tools that run remotely. A probe against a second,
   * identically configured backend would report on an object nothing executes
   * on. Omitted → the probe answers `backend_unresolved` with the reason,
   * which is the honest answer for a process that cannot reach one.
   */
  executionBackends?: import('@ethosagent/types').ExecutionBackendRegistry;
  /** Plugin loader for resolving plugin data-source paths (dashboard SQL queries). */
  pluginLoader?: import('@ethosagent/plugin-loader').PluginLoader;
  /** Path to the bundled system skills catalog directory. When set,
   *  SkillsLibrary surfaces read-only system skills alongside user
   *  skills. Omit when system skills are not available (e.g. tests). */
  catalogDir?: string;
  /**
   * McpManager instance for the MCP install flow. Boot code constructs
   * and `connect()`s it; the web-api delegates to `McpService` which
   * wraps `McpInstallFlow`. Omit when MCP is not part of this deployment
   * — `mcp.start` returns `discovery_failed` gracefully.
   */
  mcpManager?: McpManager;
  /**
   * Base URL of the web UI (e.g. `http://localhost:3000`). Used to build
   * the OAuth redirect URI for the MCP install flow. Defaults to
   * `http://localhost:3000` when omitted.
   */
  webBaseUrl?: string;
  /**
   * The world runtime's services (`CreateAgentLoopResult.worlds`, plan world-model 7.2): the ONE
   * WorldService / WorldSchemaService / WorldConfigService the loop composed, borrowed here, never a
   * second set. Absent (`world.enabled` off) → `worlds.*` answer NOT_CONFIGURED.
   */
  worlds?: WorldsRuntime;
  /** Share links (plan share-links): the store and where `ethos serve` listens. Absent → off. */
  shareLinks?: import('./features/share/service').ShareLinksHost;
  /**
   * Setter from `CreateAgentLoopResult.setOnSkillProposed`. When provided,
   * `createWebApi` registers a callback that broadcasts an
   * `evolve.skill_pending` SSE event to all connected sessions whenever
   * the improvement fork proposes a new skill candidate.
   */
  setOnSkillProposed?: (fn: (skillId: string, personalityId: string) => void) => void;
  /**
   * Setter from `CreateAgentLoopResult.setOnSkillApplied`. When provided,
   * `createWebApi` registers a callback that broadcasts an
   * `evolve.skill_applied` SSE event to all connected sessions whenever
   * the improvement fork auto-promotes a skill to the live library.
   */
  setOnSkillApplied?: (fn: (skillId: string, personalityId: string) => void) => void;
  /**
   * Subscribe closure from `CreateAgentLoopResult.onMemoryCaptured` (memory-
   * experience §3.3). Present only when proactive capture is enabled. When
   * provided and `memoryNoticesEnabled !== false`, `createWebApi` registers a
   * listener that broadcasts a `memory.captured` SSE event to the capturing
   * session so the web UI can show a quiet "· remembered: …" toast — the same
   * live feedback the CLI already prints. Capture completes after the turn's
   * chat stream closes, so this is a push event, not an AgentEvent.
   */
  onMemoryCaptured?: (
    cb: (n: { sessionId: string; scopeId: string; summary: string }) => void,
  ) => () => void;
  /**
   * Secondary mute for the `memory.captured` broadcast, resolved from
   * `display.memory_notices` (default on). Capture itself is already gated
   * default-off by `memoryCapture.enabled`; this lets a user keep capture on
   * but silence the surfaced notice. Defaults to `true` when omitted.
   */
  memoryNoticesEnabled?: boolean;
  /** Notification router for delivering process completion alerts to web sessions via SSE. */
  notificationRouter?: import('@ethosagent/types').NotificationRouter;
  /**
   * Fired after the onboarding wizard durably writes config.yaml. Boot code
   * (onboarding-mode `ethos serve`) uses this to eagerly boot the real agent
   * loop so the tool catalog and plugins are live before the first chat.
   * Fire-and-forget — errors never fail the onboarding RPC.
   */
  onSetupComplete?: () => void;
  /**
   * The install's `FunnelTracker`. When present, onboarding stamps
   * `firstLaunchAt` when `state()` answers `welcome` and records setup with the
   * keyless path on `complete` (plan keyless-first-run §6.2). Absent → no stamps.
   * `ethos serve` should pass `getFunnelTracker()`.
   */
  funnelTracker?: Pick<FunnelTracker, 'recordFirstLaunch' | 'recordSetupCompleted'>;
  /**
   * Whether a Docker execution backend can be built in this process (F1). Pass
   * `false` from the desktop in-process backend (`disableDocker: true`) so the
   * character sheet honestly renders a `local` (un-sandboxed) posture instead
   * of claiming "Sandboxed · Docker" while execution actually runs on the host.
   * Defaults to `true`.
   */
  dockerBuildable?: boolean;
  /**
   * Lane 6 (D5) — compute the arithmetic model-fit verdict for a personality
   * id. Boot code passes a closure over wiring's `resolvePersonalityModelFit`
   * (it needs the tool registry + provider config the web-api never sees);
   * the `personalities.characterSheet` RPC threads the result into the SAME
   * `renderCharacterSheet` generator the CLI uses. Absent (onboarding mode,
   * tests, desktop) → the sheet renders without the `## Model fit` section.
   * Resolving to `null` (or throwing) degrades the same way.
   */
  modelFit?: (
    personalityId: string,
  ) => Promise<import('@ethosagent/personalities').CharacterSheetModelFit | null>;
  /**
   * tools-as-code-api Lane G — script-callable surface seam for the
   * `personalities.characterSheet` RPC. The provider computes it via
   * `scriptCallableFor()` from `@ethosagent/core` against the live tool
   * registry — the SAME derivation the ScriptToolBridge enforces. Absent or
   * resolving `null` → the sheet renders without the script-callable line.
   */
  scriptSurface?: (
    personalityId: string,
  ) => Promise<import('@ethosagent/personalities').CharacterSheetScriptSurface | null>;
  /**
   * §4.7 — declared-reach seam for the `## Boundary` section of the
   * `personalities.characterSheet` RPC. The provider computes it via
   * `toolsDeclaringNetwork()` from `@ethosagent/core` against the live tool
   * registry — the SAME `capabilities` declaration G-CAP intersects per call.
   * Absent or resolving `null` → the section still renders, it just never
   * reports a guarantee as inapplicable for reach it cannot see.
   */
  boundary?: (
    personalityId: string,
  ) => Promise<import('@ethosagent/personalities').CharacterSheetBoundary | null>;
  /**
   * M-T8 — resolved `mcp_export` seam for the `## MCP export` block of the
   * `personalities.characterSheet` RPC. The provider computes it via
   * `resolveMcpExportScope()` from `@ethosagent/wiring` against the live tool
   * registry — the SAME resolver `ethos mcp serve` runs an exported turn under.
   * Absent or resolving `null` → the block still states whether the personality
   * is exported, without the resolved slice.
   */
  mcpExport?: (
    personalityId: string,
  ) => Promise<import('@ethosagent/personalities').CharacterSheetMcpExport | null>;
  /**
   * M-T9 — the Claude Desktop config for an exported personality, for the MCP
   * export section. Boot code builds it with the CLI's own entry builder and
   * client adapter (`claudeDesktopExportEntry`,
   * `apps/ethos/src/commands/mcp-export.ts`). Omitted → the section shows no
   * entry.
   */
  mcpExportDesktopEntry?: (
    personalityId: string,
    opts: { bearer: boolean },
  ) => Promise<import('@ethosagent/web-contracts').McpExportDesktopEntryWire>;
  /**
   * M-T9 — `ObservabilityStore.getEvents` over the shared observability store,
   * backing the MCP export section's Recent denials. Omitted → no denials.
   */
  readObservabilityEvents?: (filter: {
    category: string;
    limit: number;
  }) => import('@ethosagent/types').ObsEvent[];
  /**
   * Protocol route modules (A2A, Phase 3) contributed to the Hono app via the
   * explicit, reviewable seam. Each declares its mount path, auth posture, and
   * description; `enabled: false` skips it. Modules inherit the app-wide CORS +
   * error-envelope middleware but bring their own auth posture. See
   * {@link RouteModule}. serve.ts does not pass any yet — Phase 3 wires A2A here.
   */
  routeModules?: RouteModule[];
  /**
   * A2A peering service (from `@ethosagent/wiring`), built over the SAME
   * storage + baseDir as the A2A route modules so the UI/RPC and the live
   * `/a2a` handshake are one source of truth (plan §12). Consumed by the
   * peering RPC procedures wired in a later stage — threaded through here.
   */
  a2aPeering?: import('@ethosagent/wiring').A2aPeeringService;
  /**
   * Runtime A2A enable/disable control. `isEnabled` is the same predicate wired
   * into each A2A `RouteModule.enabledCheck` and the `a2a_send` tool; `setEnabled`
   * flips the live gate and persists to config. Consumed by the peering RPC
   * (later stage) — threaded through here.
   */
  a2aControl?: import('./routes/route-module').A2aControl;
  /**
   * Phase 0 — resolves the per-session context anatomy from observability.db
   * `llm_call` spans, backing `sessions.contextAnatomy` (the web Activity tab's
   * context panel). Boot code (serve) builds this over the shared
   * `SQLiteObservabilityStore`. Omitted → the RPC returns null and the panel
   * hides itself.
   */
  contextAnatomyFn?: (
    sessionId: string,
  ) => import('@ethosagent/web-contracts').ContextAnatomyWire | null;
  /**
   * Reads the merged durable activity feed from observability.db (tool/LLM
   * spans, turn traces, events), backing `activity.history`. Boot code (serve)
   * builds this over the same shared `SQLiteObservabilityStore` as
   * `contextAnatomyFn`. Omitted → the RPC returns an empty page.
   */
  activityHistoryFn?: import('./routes/index').ActivityHistoryFn;
  /**
   * P2-counters (D2/D16) — renders the OpenMetrics text `GET /metrics` (scope
   * `metrics:read`) serves. Boot code builds this via
   * `createMetricsTextProvider` over the shared `SQLiteObservabilityStore`,
   * ONCE, so its 5s TTL cache is shared across requests. Omitted → `/metrics`
   * is not mounted.
   */
  metricsTextFn?: () => Promise<string>;
  /**
   * P2-counters (D2) — records one `ethos_http_requests_total` increment per
   * request, method + status code labeled. Boot code builds this over the
   * shared `SQLiteObservabilityStore`. Omitted → requests are simply not
   * counted (no `/metrics` family, no behavior change).
   */
  recordHttpRequest?: (method: string, status: number) => void;
  /** External cron trigger (plan/phases/cron-scheduler-seam.md) — mounts
   *  `POST /cron/fire` (bearer auth, scope `cron`) when present. No config
   *  gates it — `ethos serve` / `ethos boot` always supply an
   *  `HttpFireTrigger`. Optional so embedders (and this package's own tests)
   *  can build an app without one; omitted → `/cron/fire` is not mounted. */
  cronFireTrigger?: import('./routes/cron').CronFireTrigger;
}

export interface CreateWebApiResult {
  /** Hono app the boot script `serve()`s. */
  app: Hono;
  /**
   * The chat service the API constructed internally. Surface code that
   * needs to push out-of-band SSE events (e.g. the cron worker
   * broadcasting `cron.fired`) reaches in via `chatService.broadcastAll`.
   * Mutating session state here would skip the layered architecture —
   * keep the use to push-event fan-out only.
   */
  chatService: ChatService;
  /** System-level event bus for broadcasting real-time events (cron
   *  completions, platform status, session titles, health) to the
   *  desktop app via `GET /sse/system`. */
  systemBus: SystemEventBus;
  /**
   * The binary voice lane for browser talk-mode. Boot code calls
   * `voiceSocket.attach(server)` on the listening HTTP server to serve
   * `GET /voice/ws`; skipping the call simply leaves the lane unmounted and
   * talk-mode falls back to the batch RPC path.
   */
  voiceSocket: VoiceSocket;
  /**
   * The wake-satellite lane. Boot code calls `satelliteSocket.attach(server)`
   * on the same listening server the voice lane is attached to — the two share
   * one upgrade router, so the order does not matter. Skipping the call leaves
   * `GET /satellite/ws` unmounted and no satellite can connect.
   */
  satelliteSocket: SatelliteSocket;
  /**
   * The screencast takeover lane (B3). Boot code calls
   * `takeoverSocket.attach(server)` on the same listening server as the voice
   * lane — one upgrade router, so order does not matter. Skipping the call
   * leaves `GET /browser/takeover/ws` unmounted and a takeover is handed back
   * from the chat card only.
   */
  takeoverSocket: TakeoverSocket;
  /**
   * The desktop live-view lane (plan 08 Task 6.2). Boot code calls `desktopSocket.attach(server)` on
   * the same listening server as the other lanes. Skipping the call leaves `GET /desktop/vnc/ws`
   * unmounted: the desktop view cannot connect, the agent's own desktop keeps working.
   */
  desktopSocket: DesktopVncSocket;
  /** The laptop-node lane, when `nodes` was passed. Hosts call `nodeSocket?.attach(server)` beside the satellite lane. */
  nodeSocket?: NodeSocket;
  /**
   * Force-settle every pending tool approval as a deny (audited). Boot code
   * calls this from its shutdown `cleanup()` closure before `process.exit`:
   * the auto-deny timers are `unref`'d, so without this a graceful restart
   * abandons every suspended hook with no audit row.
   */
  forceSettleApprovals: () => void;
  /**
   * F06 — end this surface's chat turns: new sends refused, queued inputs
   * dropped with an `error` notice on each tab's SSE stream, in-flight turns
   * aborted and awaited (bounded; `ChatService.close`). Hosts call it right
   * after `forceSettleApprovals` and BEFORE closing the listener, or the
   * notice is written to streams that no longer exist. `dispose()` also runs
   * it; a second call finds nothing left to close.
   */
  closeChat: () => Promise<void>;
  /**
   * How many tool approvals are still awaiting a human decision. Read by the
   * idle watcher's `web-approvals` busy source: a suspended approval is
   * in-flight work, and suspending the VM on one loses it silently
   * (plan/phases/idle-watcher.md §1 check #12).
   */
  pendingApprovalCount: () => number;
  /**
   * F06 — release what THIS call started or opened, newest first: any
   * still-suspended approval (denied and audited), the chat turns it started
   * (new sends refused, queued ones dropped, in-flight ones aborted and awaited
   * within a grace period), the dashboard refresh scheduler (its sweep in
   * progress is cancelled and awaited), every hook / listener / subscription
   * it registered on a borrowed loop, clarify bridge, router, executor or
   * capture feed, the dashboard tools it put on the borrowed tool registry, the
   * SSE buffers' reap timers, the dashboards.db and cards.db connections and
   * the team loops it built. Every step is attempted; failures reject together
   * as one `AggregateError`. Idempotent.
   *
   * ONE exception, and it is not a registration: the `setOnSkill*` callback
   * SLOTS this call fills (`opts.setOnSkillProposed` and friends) have no
   * deregister — they are single-slot setters owned by the caller, overwritten
   * by the next surface. A disposed surface's copy is inert instead (`live`),
   * pinned by `web-api-dispose.test.ts` ('start-stop-start').
   *
   * It NEVER disposes what it was handed — the agent loop, session store,
   * context log, goal pair, memory bundle, job store, MCP manager, plugin
   * loader, idempotency store: their owner outlives this surface and closes
   * them itself, after this resolves. Hosts close the HTTP server and sockets
   * first. Pinned by apps/web-api/src/__tests__/web-api-dispose.test.ts.
   */
  dispose: () => Promise<void>;
  /**
   * Hand a surface built with no `agentLoop` the real loop once the host has
   * booted it. The stand-in every service holds starts delegating to it, and
   * the main-loop registrations construction makes for a ready loop
   * (`wireMainLoop`: per-loop hooks, clarify presenter, notification adapter,
   * kanban ticket hooks) are made on it, with their releases on `dispose` —
   * which still never disposes the loop. `dangerPredicate` is for a danger
   * check that can only be built from the booted loop; it replaces the
   * construction-time one. The dashboard refresh scheduler starts here too:
   * unbound, it has no loop to refresh on.
   *
   * All or nothing: a bind whose wiring throws releases what it registered and
   * leaves the surface bindable. Returns the unbind — for a host whose own
   * adoption of the loop failed afterwards — which releases the bind and makes
   * the surface pending again. Throws when a loop is already wired; a no-op
   * (returning a no-op unbind) once this surface is disposed. All pinned by
   * __tests__/onboarding-bind-loop.test.ts.
   */
  bindAgentLoop: (
    loop: AgentLoop,
    extras?: {
      notificationRouter?: import('@ethosagent/types').NotificationRouter;
      dangerPredicate?: DangerPredicate;
      /** The loop's MCP manager — replaces the passive stand-in. */
      mcpManager?: import('@ethosagent/tools-mcp').McpManager;
      /** The loop's execution-backend registry — what Settings › Execution probes. */
      executionBackends?: import('@ethosagent/types').ExecutionBackendRegistry;
      /** The loop's skills injector — backs `personalities.renderers`. */
      skillsInjector?: SkillsInjector;
      /** The loop's personality-registry reload, run before each turn. */
      refreshPersonalities?: () => Promise<void>;
      /** The loop's self-amendment reads — backs `amendments.*`. */
      amendments?: AmendmentReader;
    },
  ) => () => Promise<void>;
  /**
   * Post one channel digest into the web notifications feed
   * (plan/phases/ambient-group-monitoring.md R12, "the digest also lands in
   * the web notifications feed").
   *
   * Wired by `apps/ethos/src/commands/boot.ts`, the one process that owns both
   * the gateway and the web API, through `GatewayConfig.channelDigestFeed`.
   *
   * It is deliberately not a new SSE event type: a digest IS a notification,
   * and the `notification` event already fans out to every connected session's
   * feed. `omittedCount` becomes the plan's second mono line ("showing 500 of
   * 2,140") rather than being dropped — the same "nothing vanishes" rule the
   * observed-chats rows follow.
   *
   * IT RETURNS A RECIPIENT COUNT, AND THE COUNT IS THE POINT. What is behind
   * this is `ChatService.broadcastAll` — an ephemeral multicast into the SSE
   * buffers of sessions that are connected AT THAT INSTANT. It is not a
   * notifications feed in the durable sense: nothing is stored, and a tab
   * opened a minute later finds no trace that the event happened. So a digest
   * generated by a 6am cron with no browser open is written to zero buffers
   * and is gone.
   *
   * That was survivable while the digest merely duplicated on the next run.
   * It stopped being survivable when the consumption watermark landed: under
   * `channelDigest.deliverTo: 'inApp'` the gateway advances the lane's cursor
   * on this sink's confirmation, so a `void` return meant the digest was
   * marked consumed and discarded permanently. Answering with the number of
   * sessions actually written to lets the gateway tell those apart; it treats
   * `0` as undelivered and leaves the cursor where it was, exactly as it
   * already does for a failed owner DM.
   */
  notifyChannelDigest: (digest: {
    /** The observed lane the digest summarises. */
    laneKey: string;
    /** The digest text itself. */
    summary: string;
    /** Messages the 500-message cap left out of the summarised window. */
    omittedCount?: number;
    /** Messages the summary was actually built from. */
    usedCount?: number;
  }) => { recipients: number };
}

export function createWebApi(opts: CreateWebApiOptions): CreateWebApiResult {
  // F06 — each thing this surface starts or opens, and each listener it puts
  // on a service it BORROWED, registers its release here right after it is
  // made. `CreateWebApiResult.dispose` runs them newest first; nothing handed
  // in through `opts` is ever closed by it. A construction that throws partway
  // releases whatever it had registered before rethrowing — construction is
  // synchronous, so the release runs in the background rather than being
  // awaited. Pinned by apps/web-api/src/__tests__/web-api-dispose.test.ts.
  const disposers = new DisposerStack();
  try {
    return assembleWebApi(opts, disposers);
  } catch (err) {
    void disposers.dispose().catch((releaseErr: unknown) => {
      console.warn(
        `[web-api] releasing a failed construction also failed: ${releaseErr instanceof Error ? releaseErr.message : String(releaseErr)}`,
      );
    });
    throw err;
  }
}

function assembleWebApi(opts: CreateWebApiOptions, disposers: DisposerStack): CreateWebApiResult {
  // Onboarding (no `agentLoop`): the real loop arrives through `bindAgentLoop`
  // (bottom); until then every service holds a stand-in that delegates to it.
  const loopPending = opts.agentLoop === undefined;
  let boundLoop: AgentLoop | undefined;
  /**
   * The rest of what a loop brings, installed by `bindAgentLoop` once
   * onboarding has booted one. Every slot below resolves through this holder:
   * a delegating stand-in (`lateDelegate`), a forwarding callback (`lateFn`),
   * or a getter on the consumer's options literal when that consumer re-reads
   * it per call. What canNOT be installed this way is listed on
   * `bindAgentLoop` — those need a restart, and the onboarding UI says so.
   */
  const bound: {
    mcpManager?: import('@ethosagent/tools-mcp').McpManager;
    executionBackends?: import('@ethosagent/types').ExecutionBackendRegistry;
    skillsInjector?: SkillsInjector;
    refreshPersonalities?: () => Promise<void>;
    amendments?: AmendmentReader;
  } = {};
  /** The loop's personality-registry refresh: the bound one, else the host's. */
  const refreshLoopPersonalities = lateFn(
    () => bound.refreshPersonalities ?? opts.refreshPersonalities,
  );
  const agentLoop: AgentLoop =
    opts.agentLoop ??
    createPendingLoop({
      bound: () => boundLoop,
      ...(opts.bootAgentLoop ? { boot: opts.bootAgentLoop } : {}),
    });

  // The composition root owns Storage construction; every repository/service
  // below receives this single instance (never a silent FsStorage fallback).
  const storage: Storage = opts.storage ?? new FsStorage();

  const secrets: SecretsResolver =
    opts.secrets ?? new FileSecretsResolver({ dir: join(opts.dataDir, 'secrets'), storage });

  // Single-slot callbacks this surface sets on a BORROWED service — the clarify
  // bridge's `web` presenter, the loop's skill-evolution setters — have no
  // unregister: the next surface's registration overwrites them. Until it
  // does (or forever, when the loop outlives this surface), they must not
  // reach a disposed surface, so each checks `live`, cleared first on dispose.
  let live = true;

  // --- Repositories (data access only) ---
  // D2 — `ETHOS_WEB_TOKEN` override, validated (fail-closed on a short value)
  // where the repository is constructed. When set, the file is never consulted.
  const envWebToken = resolveWebTokenEnv();
  const tokens = new WebTokenRepository({
    dataDir: opts.dataDir,
    storage,
    ...(envWebToken !== undefined ? { envToken: envWebToken } : {}),
  });
  // D3/D4 — the single admin record and the server-side session store behind
  // the setup wizard / login / reset endpoints.
  const webAdmin = new WebAdminRepository({ dataDir: opts.dataDir, storage });
  const webSessions = new WebSessionStore({ dataDir: opts.dataDir, storage });
  // THE cookie check (session id OR raw token, D4). Shared by every HTTP auth
  // middleware and the three WebSocket lanes — no other site compares cookies.
  const verifyAuthCookie = createCookieVerifier({ tokens, sessions: webSessions });
  const sessionsRepo = new SessionsRepository(opts.sessionStore, opts.contextLog);
  const chatRepo = new ChatRepository(opts.sessionStore);
  const completionsRepo = new CompletionsRepository(opts.sessionStore);
  const configRepo = new ConfigRepository({ dataDir: opts.dataDir, storage, secrets });
  // Always-ask tools can never be allowlisted, only leased (reach-and-containment D3-12).
  const allowlistRepo = new AllowlistRepository({
    dataDir: opts.dataDir,
    storage,
    alwaysAsk: APPROVAL_SURFACE_ALWAYS_ASK,
  });
  const leaseRepo = new LeaseRepository({ dataDir: opts.dataDir, storage });
  // Gap 11 — lazy getter so skills' `requires.tools` gates see the live
  // registry (including MCP/plugin tools registered after boot). Omitted
  // when no registry is wired: the tools gate is skipped, not failed.
  const skillsToolRegistry = opts.toolRegistry;
  const skillsLibrary = new SkillsLibrary({
    dataDir: opts.dataDir,
    storage,
    ...(opts.catalogDir ? { catalogDir: opts.catalogDir } : {}),
    ...(skillsToolRegistry
      ? { availableTools: () => new Set(skillsToolRegistry.getAvailable().map((t) => t.name)) }
      : {}),
  });
  const evolverRepo = new EvolverRepository({ dataDir: opts.dataDir, storage });
  // The mesh registry lives at ~/.ethos/meshes/default/registry.json —
  // the same path `ethos serve` writes to via meshRegistryPath('default').
  const mesh = new AgentMesh(defaultRegistryPath(), { storage });
  // Constructed here rather than alongside the other services below because
  // `CronService`'s delivery-target resolver reads through it.
  const { platformsService, roomPoliciesService } = buildPlatformServices({
    configRepo,
    secrets,
    storage,
    dataDir: opts.dataDir,
    sessions: opts.sessionStore,
  });

  const systemBus = new SystemEventBus();
  const share = buildShareFeature({
    host: opts.shareLinks,
    configSource: configRepo,
    admin: webAdmin,
    sessions: opts.sessionStore,
    webBaseUrl: opts.webBaseUrl,
    trustProxy: opts.trustProxy,
  });
  disposers.push('share-link purge', share.stop);

  // --- Services (business logic) ---
  // Typed UI cards get their own database, not a column on the STRICT
  // `messages` table: the envelopes are a rendering concern with their own
  // version, and the LLM history has no use for them.
  const cardStore = new SQLiteCardStore(join(opts.dataDir, 'cards.db'), {
    logger: new ConsoleLogger({ component: 'cards' }),
  });
  disposers.push('cards.db', () => cardStore.close());
  const sessionsService = new SessionsService({
    sessions: sessionsRepo,
    cards: cardStore,
    // Resolved at call time: `chatService` is built later (below), after this service.
    isTurnRunning: (id) => chatService.isTurnRunning(id),
    ...(share.store ? { shareLinks: share.store, actor: share.actor } : {}),
    ...(opts.contextAnatomyFn ? { contextAnatomy: opts.contextAnatomyFn } : {}),
  });
  const sharedMcpJsonStore = new McpJsonStore(storage);
  // The learning review inbox (plan `trust-before-reach.md` Part 4, L-T8). One
  // service for every human decision about a learned change: the `learning.*`
  // RPCs AND the legacy procedures (`personalities.skillCandidate*`,
  // `personalities.applyExpression`, `evolver.pending*`) decide through it, so
  // the override rule and the `learning.*` audit rows have one owner
  // (`LearningInbox`). The audit sink is the one outbox and tool approvals use:
  // "what did a human let this agent do" is one question. The legacy queues are
  // drained on first use, so a web-only deployment's inbox is not empty.
  const learningService = new LearningService({
    inbox: createLearningInbox({
      storage,
      dataDir: opts.dataDir,
      personalities: opts.personalities,
      expressions: opts.personalities,
      defaultPersonalityId: async () => (await configRepo.read())?.personality ?? 'researcher',
      ...(opts.approvalObservability ? { observability: opts.approvalObservability } : {}),
      ...(opts.learningReplay ? { replay: opts.learningReplay } : {}),
    }),
  });
  // Self-amendments, read-only (D30): resolved per call, so the reader an
  // onboarding boot installs through `bindAgentLoop` is picked up.
  const amendmentsService = new AmendmentsService(() => bound.amendments ?? opts.amendments);
  const initiativesService = buildInitiativesService(opts, storage);
  const readConfigYaml = async () => {
    const src = await storage.read(join(opts.dataDir, 'config.yaml'));
    return src === null ? null : parseConfigYaml(src);
  };
  // `gateway.private_chats` as it stands on disk, read per call: a cron job's
  // audience stamp at create, and which sessions an Expression draft may quote.
  const readPrivateChats = async () => {
    const src = await storage.read(join(opts.dataDir, 'config.yaml'));
    return src === null
      ? undefined
      : privateChatSetFrom(parseConfigYaml(src).gateway?.privateChats);
  };
  const personalitiesService = new PersonalitiesService({
    learning: learningService,
    personalities: opts.personalities,
    library: skillsLibrary,
    secrets,
    mcpJsonStore: sharedMcpJsonStore,
    ...(opts.personalitiesLlm ? { llm: opts.personalitiesLlm } : {}),
    sessions: opts.sessionStore,
    readPrivateChats,
    storage,
    dataDir: opts.dataDir,
    // `execution.ssh.*` for the character sheet's `## Execution` section — the
    // sheet must name the remote target the compose path will actually use.
    config: configRepo,
    // Reload this process's web-api registry from disk before each read so a
    // personality dropped/edited on disk (by another process, or the loop's
    // create path) is visible in the Personalities tab without a restart.
    refresh: () => opts.personalities.loadFromDirectory(join(opts.dataDir, 'personalities')),
    // Read per call by `PersonalitiesService`, so a getter is all the binding
    // this slot needs (the injector arrives with `bindAgentLoop`).
    get skillsInjector() {
      return bound.skillsInjector ?? opts.skillsInjector;
    },
    refreshLoopPersonalities,
    ...(opts.dockerBuildable === false ? { dockerBuildable: false } : {}),
    ...(opts.modelFit ? { modelFit: opts.modelFit } : {}),
    ...(opts.scriptSurface ? { scriptSurface: opts.scriptSurface } : {}),
    ...(opts.boundary ? { boundary: opts.boundary } : {}),
    ...(opts.mcpExport ? { mcpExport: opts.mcpExport } : {}),
    ...(opts.apiKeys ? { apiKeys: opts.apiKeys } : {}),
    ...(opts.mcpExportDesktopEntry ? { mcpExportDesktopEntry: opts.mcpExportDesktopEntry } : {}),
    ...(opts.readObservabilityEvents
      ? { readObservabilityEvents: opts.readObservabilityEvents }
      : {}),
    // The operator's `decisions.*`, so each personality's decision sites are
    // resolved server-side for the Edit → Config notes (plan
    // decision-provider-personality §9). Same reader as `decisionsService`.
    readDecisions: async () => (await readConfigYaml())?.decisions,
  });
  // Connected wake satellites. Constructed BEFORE `ConfigService` because the
  // Settings write path pushes to it: eng-review D5 makes a Settings save the
  // moment a route change reaches the microphones in the house. A hand-edited
  // `config.yaml` applies on the next satellite reconnect or restart instead —
  // nothing watches the file, which is documented behaviour, not a bug.
  //
  // The table is the CONFIGURED routes plus the implicit `hey <name>` default
  // every unprivileged personality answers to. Assembled here, once, so the
  // pushed `routes` frame, the lane's wake re-resolution and the Settings editor
  // cannot disagree — and the personality registry is reloaded first so a
  // personality dropped on disk gets its name back on the next table read.
  const satelliteRegistry = new SatelliteRegistry({
    readTable: async () => {
      const table = parseWakeRouting((await configRepo.read())?.passthrough ?? {});
      await opts.personalities.loadFromDirectory(join(opts.dataDir, 'personalities'));
      return withImplicitWakeRoutes(table, opts.personalities.list());
    },
  });
  const configService = new ConfigService({
    config: configRepo,
    secrets,
    // Only used to refuse a `voice.bots[]` entry bound to a personality that
    // does not exist — a phone number that rings through to nothing.
    personalities: personalitiesService,
    onUpdated: () => satelliteRegistry.refreshRoutes(),
  });
  const onboardingService = new OnboardingService({
    config: configRepo,
    personalities: opts.personalities,
    secrets,
    storage,
    dataDir: opts.dataDir,
    ...(opts.funnelTracker ? { funnel: opts.funnelTracker } : {}),
    ...(opts.onSetupComplete ? { onSetupComplete: opts.onSetupComplete } : {}),
  });
  const approvalsService = new ApprovalsService({
    allowlist: allowlistRepo,
    leases: leaseRepo,
    alwaysAsk: APPROVAL_SURFACE_ALWAYS_ASK,
    // `!== undefined`, not truthiness — `0` ("no timeout") must be threadable.
    ...(opts.approvalTimeoutMs !== undefined ? { timeoutMs: opts.approvalTimeoutMs } : {}),
    ...(opts.approvalObservability ? { observability: opts.approvalObservability } : {}),
  });
  const discoveredChats = createDiscoveredChatStore(storage, opts.dataDir);
  // Cron service degrades gracefully when no scheduler is provided —
  // tests and ACP-only deployments don't need it. Mutations throw a
  // clear error in that mode; reads return empty.
  const cronService = new CronService({
    scheduler: opts.cronScheduler ?? createPassiveScheduler(),
    // The set of chats this deployment's own bots may be pointed at. Backs the
    // Cron page's delivery picker AND the create-time refusal rules — the same
    // resolver, so the picker cannot offer something create would refuse.
    deliveryWorld: createLiveDeliveryTargetWorld({
      platforms: platformsService,
      sessions: opts.sessionStore,
      storage,
      dataDir: opts.dataDir,
      // Chats this server itself watched message a bot during a recipe's
      // inline channel setup. Without this, a bot created seconds ago has no
      // targets at all — no channel filter, no pairing row, no lane key.
      discovered: discoveredChats,
    }),
    // Read per create, like the rest of this app's config reads, so a job's
    // audience stamp sees `gateway.private_chats` as it stands on disk.
    readPrivateChats,
  });
  const skillsService = new SkillsService({
    library: skillsLibrary,
    pendingCount: async () => (await learningService.pendingSkills()).length,
  });
  const evolverService = new EvolverService({ evolver: evolverRepo, learning: learningService });
  const goalsService = new GoalsService({
    sessionStore: opts.sessionStore,
    allowCheckCommands: () => configService.goalCheckCommandsAllowed(),
    ...(opts.goals ? { goals: opts.goals } : {}),
    // A team personality's goal runs on its team's pair — the same resolution
    // `loopForPersonality` makes for that personality's chat turns. Declared
    // here, resolved through `teamLoops` (built below) at call time.
    goalsFor: async (personalityId) => (await teamLoops?.handleFor(personalityId))?.goals,
  });
  const meshService = new MeshService({ mesh });
  // Every memory surface comes from the one bundle built for the configured
  // backend (F04): the editor (`web-editor`-labelled), the Timeline history and
  // the `restore`-labelled handle all sit on that backend; the approve queue
  // stays at dataDir and replays into it. A backend with no file editor gets
  // no editor handle, and `MemoryService.requireMemory` refuses with the
  // bundle's reason.
  const memoryEditing = opts.memoryBundle.editing;
  const memoryService = new MemoryService({
    ...(memoryEditing.supported
      ? {
          memory: memoryEditing.editor,
          history: memoryEditing.history,
          restoreMemory: memoryEditing.restore,
        }
      : { editingUnsupported: memoryEditing.reason }),
    identityMap: opts.identityMap,
    pending: opts.memoryBundle.pending,
  });
  // The owner's world-model surface. Cookie-only (SCOPE_MAP has no `worlds`); the actor is the
  // same `web:<admin>` the share links record.
  const worldsService = new WorldsService({
    runtime: opts.worlds,
    actor: share.actor,
    publishWorld: (input) => share.service.publishWorld(input),
    personalityIds: async () => (await opts.personalities.list()).map((p) => p.id),
    memoryNotes: async (personalityId) => {
      const files = await memoryService.list(personalityId).catch(() => ({ items: [] }));
      return files.items.map((f) => ({ scope: `${personalityId}:${f.store}`, text: f.content }));
    },
  });
  // Ticket hooks attach to the main loop's registry when that loop is wired
  // (`wireMainLoop`) — during onboarding it does not exist yet.
  const kanbanService = new KanbanService({ mesh });
  // Team memory comes from the bundle too (F04): the same policy stack the
  // `team_memory_*` tools write through, so a web edit cannot silently
  // overwrite an agent's (`createTeamMemoryProvider`).
  const teamsService = new TeamsService({
    kanban: kanbanService,
    storage,
    teamMemory: opts.memoryBundle.teamMemory,
  });
  // Per-team loop map (D4). Membership comes from the same read model
  // `teams.list` serves, so the two never disagree about who is on a team.
  // `wireTurnLoop` (below) gives each built loop the same web hooks the main
  // loop gets; it is declared later and only ever runs after boot.
  const teamLoops = opts.createTeamLoop
    ? new TeamLoopRegistry({
        factory: opts.createTeamLoop,
        listTeams: async () =>
          (await teamsService.list()).items.map((t) => ({
            name: t.name,
            members: t.members.map((m) => m.personalityId),
            coordinator: t.coordinator,
          })),
        ...(opts.mainLoopTeam ? { mainLoopTeam: opts.mainLoopTeam } : {}),
        onCreate: (_teamName, handle) => wireTurnLoop(handle.loop, handle.notificationRouter),
      })
    : undefined;
  if (teamLoops) disposers.push('team loops', () => teamLoops.disposeAll());
  /** The loop a turn for `personalityId` runs on — its team's, else the main one. */
  const loopForPersonality = async (personalityId: string | undefined): Promise<AgentLoop> => {
    if (!teamLoops || !personalityId) return agentLoop;
    const handle = await teamLoops.handleFor(personalityId);
    return handle?.loop ?? agentLoop;
  };
  const tasksService = new TasksService({
    ...(opts.jobStore ? { store: opts.jobStore } : {}),
    ...(opts.jobRunners ? { runners: opts.jobRunners } : {}),
    ...(opts.jobControl ? { control: opts.jobControl } : {}),
  });
  const apiKeysService = new ApiKeysService(opts.apiKeys ?? null);
  // Phase 2 — global named-secrets vault + generic per-tool settings surface.
  // The registry is what makes the provider roster derived rather than
  // hand-listed — without it only the compatibility seed is offered.
  const namedSecretsService = new NamedSecretsService({
    secrets,
    ...(opts.toolRegistry ? { toolRegistry: opts.toolRegistry } : {}),
  });
  // Settings › Security › Logins — stored logins for `browser_fill_credential`.
  const credentialsService = new CredentialsService({ secrets });
  // Keys pane — the whole vault, masked, partitioned by the static catalog.
  const keysService = new KeysService({ secrets, namedSecrets: namedSecretsService });
  // Settings › Backup. Reads `backup.*` from config.yaml and the `backup`
  // system cron job for the next scheduled run; creates archives with the
  // ASYNC snapshot under the shared `backups/.lock`, and restores `identity`
  // only (plan agent-state-backup D2/D6).
  const backupService = new BackupService({
    dataDir: opts.dataDir,
    storage,
    // The SAME `<dataDir>/config.yaml` reader the rest of this app uses — the
    // service must not read `backup.*` through the process-global `ethosDir()`
    // while archiving and restoring under `opts.dataDir`.
    config: configRepo,
    secrets,
    ...(opts.cronScheduler ? { scheduler: opts.cronScheduler } : {}),
  });
  // Settings › Execution. Reads `execution.ssh.*` from the same config.yaml the
  // rest of this app reads, and probes through the LOOP's backend registry when
  // the composition root hands one in.
  // Settings → Models (T1.24, T2.2). Reads the SAME `<dataDir>/config.yaml` the
  // rest of this app reads through `parseConfigYaml`; every registry write goes
  // through `configRepo.transform` (the same lock `config.update` takes), and a
  // repoint rewrites a custom personality's `model:` through the personality
  // registry's own Storage-backed `update`.
  const modelRegistryService = new ModelRegistryService({
    // A provider write's orphaned vault entries go through the same cleanup a
    // Settings save uses, rather than a second copy of it.
    deleteOrphanedSecrets: (refs) => configService.deleteOrphanedSecrets(refs),
    readConfig: readConfigYaml,
    config: configRepo,
    personalities: {
      refresh: async () => {
        await opts.personalities.loadFromDirectory(join(opts.dataDir, 'personalities'));
      },
      list: () =>
        opts.personalities.describeAll().map((d) => ({
          id: d.config.id,
          model: d.config.model,
          voiceModel: d.config.voice?.model,
          builtin: d.builtin,
        })),
      setModel: async (id, patch) => {
        await opts.personalities.update(id, {
          ...(patch.model !== undefined ? { model: patch.model } : {}),
          ...(patch.voiceModel !== undefined ? { voice: { model: patch.voiceModel } } : {}),
        });
      },
    },
    secrets,
  });
  // Settings → Models › decision models (plan decision-provider-jev §7, §12).
  // Where Settings sets `providers/typesafe/apiKey`; it reads config.yaml with
  // the same `parseConfigYaml` reader the registry uses above, and writes
  // `decisions.provider` through `configRepo.transform`.
  const decisionsService = new DecisionsService({
    readConfig: readConfigYaml,
    config: configRepo,
    secrets,
    // Each provider's `usedBy`: reloaded from disk first, so a personality
    // edited in another process is counted without a restart.
    listPersonalities: async () => {
      await opts.personalities.loadFromDirectory(join(opts.dataDir, 'personalities'));
      return opts.personalities.describeAll().map((d) => d.config);
    },
  });
  const executionService = new ExecutionService({
    config: configRepo,
    personalities: opts.personalities,
    // Read per call by `ExecutionService`, so the getter IS the binding.
    get executionBackends() {
      return bound.executionBackends ?? opts.executionBackends;
    },
  });
  const toolSettingsService = new ToolSettingsService({
    config: configRepo,
    personalities: personalitiesService,
    secrets,
    ...(opts.toolRegistry ? { toolRegistry: opts.toolRegistry } : {}),
  });
  const digestLogger = new ConsoleLogger({ component: 'digest' });
  const digestOnError = (e: unknown) =>
    digestLogger.warn(`digest: world changes: ${e instanceof Error ? e.message : String(e)}`);
  const digestService = new DigestService({
    storage,
    dataDir: opts.dataDir,
    personalities: opts.personalities,
    learning: learningService,
    // World changes section (plan world-model 8.4): only with `world.enabled` (`opts.worlds`).
    ...(opts.worlds
      ? {
          worldChanges: createWorldChangesSource({
            service: opts.worlds.service,
            configService: opts.worlds.configService,
            onError: digestOnError,
          }),
        }
      : {}),
    onError: digestOnError,
  });
  const documentsService = new DocumentsService({
    personalities: opts.personalities,
    dataDir: opts.dataDir,
    storage,
    // Same hot-reload seam the Personalities tab uses — a workdir declaration
    // edited on disk takes effect on the next listing, without a restart.
    refresh: () => opts.personalities.loadFromDirectory(join(opts.dataDir, 'personalities')),
  });
  // Durable per-conversation voice mode. Constructed once (the store caches the
  // parsed document) and shares `<dataDir>/voice/lane-modes.json` with the
  // gateway's channel lanes, so a mode is one fact across surfaces.
  const voiceLaneModeService = new VoiceLaneModeService({
    storage,
    dataDir: opts.dataDir,
    ...(opts.voiceDefaultMode ? { defaultMode: opts.voiceDefaultMode } : {}),
  });
  // Read-only ledger view. Opens nothing until first asked, and nothing at all
  // when the gateway has never run here.
  const deliveriesService = new DeliveriesService({ dataDir: opts.dataDir, storage });
  disposers.push('delivery-ledger.db (read side)', () => deliveriesService.close());
  // The personality approval queue, `<dataDir>/outbox.db` — the same file the
  // gateway's dispatcher polls. Same lazy-open rule as the ledger above, and the
  // same borrowed-store posture: web-api records the human's DECISIONS, and the
  // gateway (the only process with adapters) does the publishing.
  //
  // The audit sink is the one `ApprovalsService` already takes: an outbox
  // decision lands in `ethos audit decisions` next to a tool approval because
  // "what did a human let this agent do" is one question, not two. `OutboxService`
  // writes those rows itself — nothing here writes a second copy.
  const outboxService = new OutboxService({
    dataDir: opts.dataDir,
    storage,
    ...(opts.approvalObservability ? { observability: opts.approvalObservability } : {}),
    // Team membership has one owner (the manifest, via TeamsService). The outbox
    // pane borrows it rather than re-deriving a roster the Teams tab could
    // disagree with. An unreadable or unknown team lists nothing.
    teamMembers: async (teamId) => {
      try {
        const detail = await teamsService.get(teamId);
        return detail.members.map((m) => m.personalityId);
      } catch {
        return [];
      }
    },
  });
  disposers.push('outbox.db (decisions)', () => outboxService.close());
  // Read-only telephony call history, `<dataDir>/calls.db` — the same file the
  // gateway writes. Same lazy-open rule as the ledger above: a deployment with
  // no telephony never grows the database by opening a Settings page.
  const callsService = new CallsService({ dataDir: opts.dataDir, storage });
  disposers.push('calls.db (read side)', () => callsService.close());
  // Read-only observe-mode lane summaries, `<dataDir>/channel-transcript.db` —
  // the same file the gateway writes. Same lazy-open rule again: a deployment
  // where no chat is observed never grows the database by rendering a page.
  const observedChatsService = new ObservedChatsService({ dataDir: opts.dataDir, storage });
  disposers.push('channel-transcript.db (read side)', () => observedChatsService.close());
  const voiceService = new VoiceService({
    sttRegistry: opts.sttProviderRegistry,
    providerName: opts.sttProviderName,
    providerConfig: opts.sttProviderConfig,
    secrets,
    configGetter: async () => {
      const raw = await configRepo.read();
      // Keys are stored as `${secrets:<ref>}` (G-SEC) — resolve before the
      // value reaches a provider factory, which expects a usable key.
      const resolveKey = async (v: string | undefined): Promise<string | undefined> =>
        v ? await resolveSecretRef(v, secrets) : v;
      if (!raw) return null;
      // The rosters are edited from Settings → Voice, so they are read live
      // here rather than trusted from the boot snapshot: an entry added a
      // minute ago must be selectable and previewable without a restart.
      const resolveRoster = async <E extends { apiKey?: string }>(
        roster: Record<string, E>,
      ): Promise<Record<string, E>> => {
        const out: Record<string, E> = {};
        for (const [name, entry] of Object.entries(roster)) {
          const apiKey = await resolveKey(entry.apiKey);
          out[name] = apiKey === undefined ? entry : { ...entry, apiKey };
        }
        return out;
      };
      const ttsRoster = await resolveRoster(parseTtsRoster(raw.passthrough));
      const sttRoster = await resolveRoster(parseSttRoster(raw.passthrough));
      const realtimeRoster = await resolveRoster(parseRealtimeRoster(raw.passthrough));
      const tier = raw.passthrough['voice.tier'];
      const rawBudget = Number(raw.passthrough['voice.realtime.sessionBudgetUsd']);
      const budgetUsd = Number.isFinite(rawBudget) && rawBudget > 0 ? rawBudget : null;
      return {
        voiceProvider: raw.voiceProvider,
        voiceApiKey: await resolveKey(raw.voiceApiKey),
        voiceBaseUrl: raw.voiceBaseUrl,
        voiceModel: raw.voiceModel,
        voiceTtsProvider: raw.voiceTtsProvider,
        voiceTtsApiKey: await resolveKey(raw.voiceTtsApiKey),
        voiceTtsVoice: raw.voiceTtsVoice,
        voiceTtsBaseUrl: raw.voiceTtsBaseUrl,
        voiceTtsModel: raw.voiceTtsModel,
        ...(Object.keys(ttsRoster).length > 0 ? { voiceTtsProviders: ttsRoster } : {}),
        ...(Object.keys(sttRoster).length > 0 ? { voiceSttProviders: sttRoster } : {}),
        ...(Object.keys(realtimeRoster).length > 0
          ? { voiceRealtimeProviders: realtimeRoster }
          : {}),
        voiceRealtimeDefault: raw.passthrough['voice.realtime.default'] ?? null,
        voiceTier: tier === 'pipeline' || tier === 'realtime' ? tier : null,
        // The cap on ONE realtime session, read live for the same reason the
        // roster is: it is edited in Settings → Voice, and an operator who has
        // just lowered it means the next call, not the next restart.
        voiceRealtimeSessionBudgetUsd: budgetUsd,
      };
    },
    ...(opts.sttRoster ? { sttRoster: opts.sttRoster } : {}),
    ttsRegistry: opts.ttsProviderRegistry,
    ttsProviderName: opts.ttsProviderName,
    ttsProviderConfig: opts.ttsProviderConfig,
    ...(opts.ttsRoster ? { ttsRoster: opts.ttsRoster } : {}),
    // Realtime (speech-to-speech) tier. The registry is injected; the roster,
    // its default entry and the tier default are read LIVE above, so a realtime
    // provider added in Settings is mintable on the next call.
    ...(opts.realtimeProviderRegistry ? { realtimeRegistry: opts.realtimeProviderRegistry } : {}),
    ...(opts.realtimeRoster ? { realtimeRoster: opts.realtimeRoster } : {}),
    ...(opts.realtimeDefault ? { realtimeDefault: opts.realtimeDefault } : {}),
    ...(opts.voiceTier ? { tier: opts.voiceTier } : {}),
    // The typed cap, from `EthosConfig.voice.realtime.sessionBudgetUsd`. Live
    // config still wins; this is the route that does not depend on the live
    // read existing.
    ...(opts.realtimeSessionBudgetUsd !== undefined
      ? { realtimeSessionBudgetUsd: opts.realtimeSessionBudgetUsd }
      : {}),
    ...(opts.trustedVoicePlugins ? { trustedVoicePlugins: opts.trustedVoicePlugins } : {}),
    // Per-personality voice on the browser path: the same registry the
    // Personalities tab refreshes, so an edited `voice.tts_voice` is heard on
    // the next spoken reply without a restart.
    personalities: opts.personalities,
    // Who a realtime session is (SOUL.md + the consult boundary policy) and
    // what it may call (generated from the wired tool registry). Baked into
    // the ephemeral credential at mint: a live session is configured once.
    realtimeSurface: createRealtimeSurface({
      storage,
      ...(opts.toolRegistry ? { toolRegistry: opts.toolRegistry } : {}),
      personalities: opts.personalities,
      refresh: refreshLoopPersonalities,
    }),
  });
  // `display.voice_*` compatibility read-through for the browser lane's
  // barge-in tuning (Conflict 2, L1 — plan §7). Read live, the same reason the
  // voice rosters in `voiceService`'s `configGetter` above are: an operator
  // who just changed Settings → Voice → Advanced means the next call, not the
  // next restart. `voiceStack.createSession` only applies this when
  // `voice.bargeIn.browser` is unset.
  const legacyBargeInTuning = async (): Promise<VoiceBargeInTuning> => {
    const raw = await configRepo.read();
    return raw ? readLegacyBrowserBargeInTuning(raw.passthrough) : {};
  };
  // The persistent binary voice lane (talk-mode). Constructed here so it shares
  // this process's VoiceService — same provider resolution, same egress gate as
  // the batch RPCs — but it only carries traffic once boot code attaches it to
  // the listening HTTP server (`voiceSocket.attach(server)`).
  const realtimeControlRegistry = opts.toolRegistry;
  const voiceSocket = createVoiceSocket({
    // The pipeline tier's browser lane: each connection gets its own
    // `VoiceSession` from the deployment's voice stack, keyed
    // `voice:web:browser:<client>` — never the typed chat session. Absent
    // `opts.voiceStack` (no `voice.*` configured) → the opener resolves null
    // per connection and the lane refuses `audio` frames honestly instead of
    // pretending to listen.
    session: (laneId: string) =>
      createBrowserVoiceSessionOpener(
        {
          voiceStack: opts.voiceStack,
          agentLoop,
          // A spoken turn for a team member runs on its team's loop too (D4).
          loopFor: loopForPersonality,
          personalities: opts.personalities,
          legacyBargeInTuning,
        },
        laneId,
      ),
    // The realtime tier's CONTROL channel: same socket, same credential, but
    // the frames carry tool calls and transcripts instead of audio. Wired only
    // when a tool registry exists — without one there is nothing to consult,
    // and a lane that accepted the frames anyway would advertise an agent it
    // cannot reach.
    ...(realtimeControlRegistry
      ? {
          realtime: (laneId: string) => {
            // No gate, no realtime lane. `before_tool_call` is what stands
            // between a spoken request and a tool call, and onboarding's
            // stand-in has no hooks until a loop is bound — a control channel
            // opened then would run tools unchecked. Refuse it; the audio lane
            // is unaffected. Pinned by __tests__/onboarding-bind-loop.test.ts.
            const hooks = agentLoop.hooks;
            // Same for the redaction seam: the stand-in reads it as undefined.
            const resultRedaction = agentLoop.resultRedaction;
            if (!hooks || !resultRedaction) return null;
            return createRealtimeControlDeps(
              {
                toolRegistry: realtimeControlRegistry,
                hooks,
                resultRedaction,
                sessions: opts.sessionStore,
                resolvePersonality: (personalityId) => agentLoop.resolvePersonality(personalityId),
                defaults: opts.chatDefaults,
                // Per-audio-minute pricing + the session cap, resolved from the
                // same roster selection the mint makes. The browser is never
                // asked what a minute costs.
                pricing: (personalityId) => voiceService.realtimeSessionCost(personalityId),
                // The loop already holds this talk session's spend under its
                // lane key — every `agent_consult` turn runs there — so audio
                // minutes join the same total rather than starting a second one.
                budget: agentLoop,
                // Per-turn latency for the hosted tier. The browser owns the
                // media socket here, so the moment it reports is the only
                // measurement of mouth-to-ear that exists; it lands in the
                // deployment's ONE span writer, beside the pipeline tier's.
                ...(opts.voiceSpans ? { spans: opts.voiceSpans } : {}),
              },
              laneId,
            );
          },
        }
      : {}),
    authenticate: async (req) => {
      const cookie = readCookie(req.headers.cookie, AUTH_COOKIE);
      return cookie ? verifyAuthCookie(cookie) : false;
    },
    ...(opts.allowedOrigins ? { allowedOrigins: opts.allowedOrigins } : {}),
  });
  // The wake-satellite lane (`GET /satellite/ws`). Same process, same cookie,
  // same VoiceService and same AgentLoop as the browser lane — which is why it
  // is mounted here rather than on the gateway: pushing a routing table to a
  // connected microphone is then an in-process call.
  //
  // Hoisted so the per-lane deps factory closes over a narrowed value rather
  // than re-reading an optional field on every socket.
  const satelliteObservability = opts.satelliteObservability;
  const satelliteSocket = createSatelliteSocket({
    registry: satelliteRegistry,
    deps: () => ({
      transcribe: (audio, transcribeOpts) =>
        voiceService.transcribeBytes(
          audio.data,
          audio.mimeType,
          transcribeOpts.signal,
          transcribeOpts.personalityId ? { personalityId: transcribeOpts.personalityId } : {},
        ),
      synthesize: (text, synthOpts) => voiceService.synthesizeStream(text, synthOpts),
      resolvePersonality: async (id) => {
        // Refresh BOTH registries before resolving: the loop's (which decides
        // the turn) and this process's (which the sheet/editor reads). A route
        // naming a personality deleted since the last push must be refused
        // against what is on disk now, not against a boot snapshot.
        await refreshLoopPersonalities();
        await opts.personalities.loadFromDirectory(join(opts.dataDir, 'personalities'));
        const config = opts.personalities.get(id);
        // Unknown resolves privileged as well as absent — nothing downstream
        // should ever read `privileged: false` off a personality that is not
        // there.
        if (!config) return { exists: false, privileged: true };
        return { exists: true, privileged: isPrivilegedPersonality(config) };
      },
      // A wake turn for a team member runs on its team's loop (D4).
      runTurn: ({ text, sessionKey, personalityId, signal }) =>
        runOnLoop(loopForPersonality(personalityId), (loop) =>
          // audience: private-by-design (satellite wake — a physical room, a stated known limitation)
          loop.run(text, {
            sessionKey,
            personalityId,
            abortSignal: signal,
            // A wake turn IS a spoken turn even though the transcript is text by
            // the time the loop sees it — the annotation is what the approval
            // gate reads to tell a spoken request from a typed one.
            voiceOrigin: { transport: 'satellite-wake', speaker: 'owner' },
          }),
        ),
      voiceMode: (laneKey) => voiceLaneModeService.getForLane(laneKey),
      // One bot identity per web-api, the same single value the browser
      // realtime lane assumes (`createRealtimeControlDeps`).
      laneKey: (nodeId, personalityId) => satelliteLaneKey('web', nodeId, personalityId),
      ...(satelliteObservability
        ? {
            observe: (code: string, details: Record<string, unknown>) =>
              satelliteObservability.recordSafetyBlock({ code, details }),
          }
        : {}),
    }),
    authenticate: async (req) => {
      const cookie = readCookie(req.headers.cookie, AUTH_COOKIE);
      return cookie ? verifyAuthCookie(cookie) : false;
    },
    ...(opts.allowedOrigins ? { allowedOrigins: opts.allowedOrigins } : {}),
  });
  const wakeRoutesService = new WakeRoutesService({
    config: configService,
    personalities: personalitiesService,
    registry: satelliteRegistry,
  });
  const debugService = new DebugService({ sessionStore: opts.sessionStore, agentLoop });
  // Project-level plugins (`<cwd>/.ethos/plugins/`) are out of scope
  // for v1; user-level only is the standard install path. Threading
  // `workingDir` from boot would be the next step when we add it.
  const pluginsService = new PluginsService({ storage, dataDir: opts.dataDir });
  // MCP install flow — the service wraps McpInstallFlow (OAuth DCR dance)
  // and delegates personality attachment back through PersonalitiesService.
  // When mcpManager is omitted, a passive stub rejects mutations cleanly.
  const mcpService = new McpService({
    // The bound manager once onboarding boots one; until then the passive
    // stand-in, whose whole contract is "reads work, mutations refuse".
    mcpManager: lateDelegate(() => bound.mcpManager ?? opts.mcpManager, createPassiveMcpManager()),
    personalityUpdater: {
      get: (id) => {
        const d = opts.personalities.describe(id);
        if (!d) return undefined;
        return { id: d.config.id, mcp_servers: d.config.mcp_servers };
      },
      update: (id, patch) => personalitiesService.update(id, patch),
    },
    secrets,
    mcpJsonStore: sharedMcpJsonStore,
    isBuiltinPersonality: (id) => opts.personalities.describe(id)?.builtin ?? false,
    logger: new ConsoleLogger({ component: 'mcp' }),
    redirectUri: opts.webBaseUrl
      ? `${opts.webBaseUrl}/oauth/callback`
      : 'http://localhost:3000/oauth/callback',
  });
  disposers.push('mcp device sign-ins', () => mcpService.dispose());
  // Catalog — read-only browse over the in-repo index. The three "already
  // here" reads are injected so the service imports no extension.
  const catalogService = new CatalogService({
    listMcpNames: async () => (await sharedMcpJsonStore.read()).map((c) => c.name),
    listInstalledPlugins: async () => (await pluginsService.list()).plugins,
    skillInstalled: catalogSkillInstalled(storage, opts.dataDir),
    // `catalog.install`: composed in wiring (packages/wiring/src/catalog-install.ts),
    // so this app imports no extension. Neither installer grants anything (D9).
    installPlugin: (entry) =>
      installCatalogPlugin(entry, {
        installPinned: (pin, o) =>
          pluginsService.installCatalogPin(pin, { refuseScan: o.refuseScan, tier: o.tier }),
      }),
    installSkill: (entry) => installCatalogSkill(entry, { storage, dataDir: opts.dataDir }),
    personalities: {
      get: (id) => {
        const d = opts.personalities.describe(id);
        if (!d) return undefined;
        return { builtin: d.builtin, allow: d.config.skills?.global_ingest?.allow ?? [] };
      },
      // The registry's own update path; the patch names only the allow list.
      setAllow: async (id, allow) => {
        await personalitiesService.update(id, { skills: { global_ingest: { allow } } });
      },
    },
  });
  // Recipes — the install pipeline's orchestration half. Every write it makes
  // goes through the services above, so a recipe cannot reach past a refusal
  // any of them already enforces (`CronService`'s delivery rules above all).
  const recipesService = new RecipesService({
    personalities: personalitiesService,
    cron: cronService,
    mcp: mcpService,
    plugins: pluginsService,
    ...(opts.toolRegistry ? { toolRegistry: opts.toolRegistry } : {}),
    // Read-only: preflight asks whether a recipe's tools already have the
    // credential they need (a search key), so the question is answered before
    // the install rather than at the first scheduled run.
    keys: keysService,
    // Where a chosen key is RECORDED. `web_search` reads its personality
    // binding to resolve `providers/<provider>/<name>`; without this the
    // install could only ever leave the tool on its default-named key.
    toolSettings: toolSettingsService,
    // Lets a recipe create and bind the bot it delivers through, instead of
    // pointing at a Communications page that cannot help until the personality
    // the recipe is about to write already exists.
    channelSetup: createLiveChannelSetupWorld({
      platforms: platformsService,
      discovered: discoveredChats,
    }),
    storage,
    dataDir: opts.dataDir,
  });
  const labService = new LabService({ dataDir: opts.dataDir, loop: agentLoop, storage });
  // F3+F4 — drives `POST /v1/chat/completions`. Shares the AgentLoop with
  // the web chat surface so personality reloads + tool wiring reach both.
  const completionsService = new CompletionsService({
    loop: agentLoop,
    sessions: completionsRepo,
    defaults: opts.chatDefaults,
    refreshPersonalities: refreshLoopPersonalities,
  });

  const dashboardsService = new DashboardsService({
    dbPath: join(opts.dataDir, 'dashboards.db'),
    pluginLoader: opts.pluginLoader,
  });

  // Share the DashboardsService's DB handle with DashboardStore so
  // agent-driven dashboard_create / dashboard_add_panel tools operate on
  // the same connection — no duplicate WAL handle.
  disposers.push('dashboards.db', () => dashboardsService.close());
  const dashboardStore = new DashboardStore(dashboardsService.getDb());

  // Register agent-driven dashboard tools when a tool registry is available.
  // The registry is borrowed (the loop's), so the tools come back off it on
  // dispose — they write through the dashboards.db handle closed above.
  const borrowedToolRegistry = opts.toolRegistry;
  if (borrowedToolRegistry) {
    const dashboardTools = buildDashboardTools(dashboardStore);
    for (const tool of dashboardTools) {
      borrowedToolRegistry.register(tool);
    }
    disposers.push('dashboard tools', () => {
      for (const tool of dashboardTools) borrowedToolRegistry.unregister(tool.name);
    });
  }

  // One buffer per process — keyed internally by sessionId. Bridges are
  // owned by ChatService. The reap callback lets the bridge map drain
  // alongside the SSE buffer so a long-running server doesn't accumulate
  // an AgentBridge per session forever (memory leak otherwise).
  const buffer = new SessionStreamBuffer<SseEvent>();
  // Cross-session activity feed (`GET /sse/activity`). One shared bucket under
  // a single fixed key, so touch/disconnect/reap apply to the whole feed — the
  // per-personality isolation is applied at READ time by
  // `ChatService.subscribeActivity`'s filter, NOT by the buffer. Larger
  // capacity than the per-session buffer because it aggregates every session.
  const activityBuffer = new SessionStreamBuffer<ActivityEvent>({ capacity: 5000 });
  // `destroy` cancels pending reaps without firing `onReap` — nobody is left
  // for a late reap to tell.
  disposers.push('sse buffers', () => {
    buffer.destroy();
    activityBuffer.destroy();
  });
  const chatService = new ChatService({
    loop: agentLoop,
    sessions: chatRepo,
    buffer,
    activityBuffer,
    defaults: opts.chatDefaults,
    cardStore,
    onForget: (sessionId) => approvalsService.cancelForSession(sessionId),
    ...(opts.titleFn ? { titleFn: opts.titleFn } : {}),
    ...(opts.onTurnDone ? { onTurnDone: opts.onTurnDone } : {}),
    systemBus,
    ...(opts.attachmentCache ? { attachmentCache: opts.attachmentCache } : {}),
    refreshPersonalities: refreshLoopPersonalities,
    ...(teamLoops ? { teamLoops } : {}),
  });
  buffer.onReap = (sessionId) => {
    chatService.forget(sessionId);
  };

  // Where the per-loop registrations below put their releases: this surface's
  // own stack, except while `bindAgentLoop` is wiring a late loop — then a
  // stack of that bind's own, so a failed or undone bind releases exactly what
  // it registered and nothing else.
  let loopReleases: DisposerStack = disposers;

  // Register web notification adapter — delivers process/plugin notifications
  // (router keyed by sessionKey) to the session's SSE stream as a
  // `notification` event. The `session_start` hook is the one place both
  // `sessionId` (what the SSE buffer is keyed by) and `sessionKey` (what the
  // router routes by) are known. Deregistration piggybacks on the buffer's
  // onReap (which already drives chatService.forget).
  const wireNotificationRouter = (
    loop: AgentLoop,
    router: import('@ethosagent/types').NotificationRouter,
  ): void => {
    const sessionKeysById = new Map<string, string>();
    // The router is the loop's (borrowed): every adapter this surface put on
    // it comes back off on dispose, not only the ones a reap happened to clear.
    loopReleases.push('notification adapters', () => {
      for (const sessionKey of sessionKeysById.values()) router.deregister(sessionKey);
      sessionKeysById.clear();
    });
    const offSessionStart = loop.hooks.registerVoid('session_start', async (payload) => {
      sessionKeysById.set(payload.sessionId, payload.sessionKey);
      router.register(payload.sessionKey, {
        send: async (message: string) => {
          chatService.broadcast(payload.sessionId, { type: 'notification', message });
        },
        injectUserMessage: async (message: string) => {
          // Input injection isn't supported on the web surface — surface the
          // message as a notification instead of dropping it.
          chatService.broadcast(payload.sessionId, { type: 'notification', message });
        },
      });
    });
    loopReleases.push('notification session_start hook', offSessionStart);
    const originalOnReap = buffer.onReap;
    buffer.onReap = (sessionId: string) => {
      const sessionKey = sessionKeysById.get(sessionId);
      if (sessionKey !== undefined) {
        router.deregister(sessionKey);
        sessionKeysById.delete(sessionId);
      }
      originalOnReap?.(sessionId);
    };
  };
  // Bridge approvals → SSE. The hook fires when the agent reaches a
  // dangerous tool call; the resolved event lets every tab on the same
  // session auto-dismiss the modal once any one of them decides.
  approvalsService.onPending((sessionId, request) => {
    chatService.broadcast(sessionId, { type: 'tool.approval_required', request });
  });
  approvalsService.onResolved((sessionId, approvalId, decision, decidedBy) => {
    chatService.broadcast(sessionId, {
      type: 'approval.resolved',
      approvalId,
      decision,
      decidedBy,
    });
  });

  // Session key ↔ session id translation. The `session_start` hook is the one
  // place both `sessionKey` (what background jobs/routers key by) and
  // `sessionId` (what the SSE buffer/ChatService is keyed by) are known
  // together. Shared by the clarify presenter below (a delegated clarify's
  // `PendingClarify.sessionId` is actually a job's `childSessionKey`, not a
  // web session id — see job-session.ts) and the delegated-run bridge
  // further down, which turns `RunUpdateDigest.parentSessionKey` /
  // `BackgroundJob.parentSessionKey` into the same session id the same way.
  const sessionIdsByKey = new Map<string, string>();
  const sessionKeysById = new Map<string, string>();
  const trackSessionKeys = (loop: AgentLoop): void => {
    const off = loop.hooks.registerVoid('session_start', async (payload) => {
      sessionIdsByKey.set(payload.sessionKey, payload.sessionId);
      sessionKeysById.set(payload.sessionId, payload.sessionKey);
    });
    loopReleases.push('session-key session_start hook', off);
  };
  const previousOnReapForSessionKeys = buffer.onReap;
  buffer.onReap = (sessionId: string) => {
    const key = sessionKeysById.get(sessionId);
    if (key !== undefined) {
      sessionIdsByKey.delete(key);
      sessionKeysById.delete(sessionId);
    }
    previousOnReapForSessionKeys?.(sessionId);
  };

  // Bridge clarify → SSE. The `clarify` tool registers a pending request on
  // the loop's ClarifyBridge; present it to the browser over the same SSE
  // channel approvals use, and broadcast the resolution so the card collapses
  // on every tab. A boot sweep clears rows that expired while the process
  // was down.
  //
  // `req.sessionId` (a `PendingClarify`) means two different things depending
  // on the caller: an interactive clarify sets it to the real session id, but
  // a background/delegated clarify (`req.jobId !== undefined`) sets it to the
  // job's `childSessionKey` — not a session the SSE buffer knows about. For
  // that case, resolve the job's `parentSessionKey` and translate it through
  // the map above instead.
  const presentClarify = (clarifyBridge: NonNullable<AgentLoop['clarifyBridge']>): void => {
    const offPresenter = clarifyBridge.registerPresenter('web', async (req) => {
      if (!live) return;
      // ClarifyBridge.presentNow() awaits this presenter inside a bare
      // `.catch(() => {})` (see clarify-bridge.ts) — a throw here is
      // otherwise invisible anywhere in the process. Log before rethrowing
      // so a routing/lookup failure shows up in server output instead of
      // just silently never presenting the card.
      try {
        const sessionId =
          req.jobId !== undefined
            ? await resolveJobSessionId(req.jobId, opts.jobStore, sessionIdsByKey)
            : req.sessionId;
        // No open session for this key — a CLI/gateway-spawned clarify, or no
        // browser tab open for it. Nothing to present here.
        if (!sessionId) return;
        chatService.broadcast(sessionId, {
          type: 'clarify.request',
          requestId: req.requestId,
          question: req.question,
          ...(req.options ? { options: req.options } : {}),
          ...(req.default !== undefined ? { default: req.default } : {}),
          // Present when a delegated run asked (D22) — the browser draws the
          // question inside that run's card instead of floating it.
          ...(req.jobId !== undefined ? { jobId: req.jobId } : {}),
          defaultDeadlineAt: req.defaultDeadlineAt,
          // D3 — without these the browser cannot tell a takeover from a
          // question, and `ClarifyRequestEventSchema` (strict) would strip
          // them anyway. Absent `kind` reads as `question` on the far side.
          ...(req.kind !== undefined ? { kind: req.kind } : {}),
          ...(req.meta !== undefined ? { meta: req.meta } : {}),
        });
      } catch (err) {
        console.warn(
          `[chat] clarify presenter failed for request ${req.requestId}: ${err instanceof Error ? err.message : String(err)}`,
        );
        throw err;
      }
    });
    const offResolved = clarifyBridge.onResolved((row, response) => {
      void (async () => {
        const sessionId =
          row.jobId !== undefined
            ? await resolveJobSessionId(row.jobId, opts.jobStore, sessionIdsByKey)
            : row.sessionId;
        if (!sessionId) return;
        chatService.broadcast(sessionId, {
          type: 'clarify.resolved',
          requestId: row.requestId,
          source: response?.source ?? 'timeout-no-default',
        });
      })().catch((err) => {
        console.warn(
          `[chat] clarify.resolved broadcast failed for request ${row.requestId}: ${err instanceof Error ? err.message : String(err)}`,
        );
      });
    });
    loopReleases.push('clarify web presenter', offPresenter);
    loopReleases.push('clarify resolved listener', offResolved);
    // Fix 4 (pi-delegation.md §1b) — rebuild lane bookkeeping for rows that
    // survived a restart (must run AFTER the presenter above is
    // registered — hydrate() only adopts rows this bridge can present).
    void clarifyBridge.hydrate();
    void clarifyBridge.sweep();
  };

  // Register the web `before_tool_call` hook on the loop. CLI/TUI/ACP
  // profiles get the synchronous terminal guard from `@ethosagent/wiring`;
  // the web profile skips that registration so this hook is the sole
  // gatekeeper for dangerous calls. Without a predicate (e.g. tests) every
  // tool call passes through unattended.
  // Onboarding's danger check can only be built from the booted loop, so
  // `bindAgentLoop` may replace this before the main loop is wired.
  let dangerPredicate = opts.dangerPredicate;
  const registerApprovalHook = (loop: AgentLoop): void => {
    if (!dangerPredicate) return;
    const off = loop.hooks.registerModifying(
      'before_tool_call',
      createWebApprovalHook({
        approvals: approvalsService,
        isDangerous: dangerPredicate,
        // The web profile registers no terminal/process guard hook, so this is
        // what keeps a stored grant or lease from approving a hardline
        // command (openclaw-advisory-fixes Item 10).
        isHardline: (payload) => hardlineReason(payload) !== null,
        // No modal for a call the personality's allowlist refuses anyway.
        refusedAnyway: notPermittedRefusal(loop),
      }),
    );
    loopReleases.push('web approval hook', off);
  };

  // The main loop gets what every loop gets (`wireTurnLoop`, below) plus what
  // only the main loop gets: the kanban service's ticket hooks. Made here while
  // construction is still opening things, so a later throw releases them; a
  // pending (onboarding) loop is wired by `bindAgentLoop` instead.
  const wireMainLoop = (
    loop: AgentLoop,
    router: import('@ethosagent/types').NotificationRouter | undefined,
  ): void => {
    wireTurnLoop(loop, router);
    loopReleases.push('kanban ticket hooks', kanbanService.useHooks(loop.hooks));
  };
  if (!loopPending) wireMainLoop(agentLoop, opts.notificationRouter);

  const nodeLane =
    opts.nodes && opts.apiKeys
      ? createNodeLane({
          hub: opts.nodes.hub,
          apiKeys: opts.apiKeys,
          ...(opts.trustProxy !== undefined ? { trustProxy: opts.trustProxy } : {}),
        })
      : undefined;
  if (nodeLane) disposers.push('node lane', () => nodeLane.close());

  // The screencast takeover lane (B3). Same cookie, same Origin policy and the
  // same upgrade router as the voice lane. Mounted unconditionally: a lane the
  // registry cannot resolve refuses with a sentence naming the reason, and a
  // path that simply 404s tells a viewer nothing about WHY it cannot drive the
  // browser. Hand-back is `ClarifyBridge.respond` — the same call the chat
  // card's button makes through `clarify.respond`, so the two ways out of a
  // takeover converge on one resolution path rather than two teardowns.
  const takeoverSocket = createTakeoverSocket({
    ...(opts.browserTakeoverSessions ? { sessions: opts.browserTakeoverSessions } : {}),
    // Not conditional on the bridge, because the lane's `handback` is not
    // optional: `closed: handed_back` is only ever sent after this reports
    // `resolved: true`, and a process that cannot resolve says so with
    // `handback_failed` rather than reporting a hand-back nothing performed. A
    // deployment with no `ClarifyBridge` has no clarify to park on either, so
    // that branch is unreachable in practice — it exists so the impossible
    // case is loud.
    //
    // The evidence is `ClarifyBridge.respond`'s own return value
    // (`ClarifyRespondOutcome`), not an inference drawn around the call. This
    // used to route through a `respondAndConfirm` helper that registered an
    // `onResolved` listener and tested object identity against the response it
    // had just passed in — which read a FIRST-WRITER-WINS discard as success,
    // because the bridge notifies listeners with the caller's own object even
    // when it throws that answer away. `resolved` now comes from the branch
    // that made the decision.
    handback: async (requestId: string) => {
      // Read per call: during onboarding the bridge arrives with `bindAgentLoop`.
      const clarifyBridge = agentLoop.clarifyBridge;
      if (!clarifyBridge) {
        return {
          resolved: false as const,
          reason: 'this Ethos process has no clarify bridge to resolve the takeover',
        };
      }
      clarifyBridge.recordPresence('web');
      const outcome = await clarifyBridge.respond({
        requestId,
        answer: 'handed back',
        source: 'user',
      });
      return outcome.resolved
        ? { resolved: true as const }
        : { resolved: false as const, reason: clarifyUnresolvedMessage(outcome.reason) };
    },
    authenticate: async (req) => {
      const cookie = readCookie(req.headers.cookie, AUTH_COOKIE);
      return cookie ? verifyAuthCookie(cookie) : false;
    },
    ...(opts.allowedOrigins ? { allowedOrigins: opts.allowedOrigins } : {}),
  });

  // The desktop live-view lane (plan 08 Task 6.2) and the `desktop.*` RPCs over it. Same cookie,
  // Origin policy and upgrade router as the lanes above. "May this caller see this desktop" is "can
  // they see this chat session", asked of the same `SessionsService.get` the chat RPCs use.
  const desktopSessionVisible = async (sessionId: string): Promise<boolean> => {
    try {
      await sessionsService.get(sessionId, { withMessages: false });
      return true;
    } catch (err) {
      if (err instanceof EthosError && err.code === 'SESSION_NOT_FOUND') return false;
      throw err;
    }
  };
  const desktopSocket = createDesktopVncSocket({
    ...(opts.desktopSessions ? { registry: opts.desktopSessions } : {}),
    authenticate: async (req) => {
      const cookie = readCookie(req.headers.cookie, AUTH_COOKIE);
      return cookie ? verifyAuthCookie(cookie) : false;
    },
    sessionVisible: desktopSessionVisible,
    ...(opts.allowedOrigins ? { allowedOrigins: opts.allowedOrigins } : {}),
  });
  const desktopService = new DesktopService({
    ...(opts.desktopSessions ? { registry: opts.desktopSessions } : {}),
    viewers: desktopSocket.viewers,
    sessionVisible: desktopSessionVisible,
  });

  // Bridge delegated runs → SSE (pi-delegation G9/D11/D20 = I15, §4.9/D27 = I18).
  //
  // The problem this solves: a background job's own events fire on its
  // `childSessionKey`, which is not a web session anyone is subscribed to. A run
  // card in the PARENT chat fed by those would render once and freeze at
  // `queued` while the run finished. So the executor publishes a coalesced
  // digest keyed by `parentSessionKey`, and this block reuses the key→id map
  // above (built by the same `session_start` hook) to turn that session KEY
  // into the session ID the SSE buffer is keyed by. A run card therefore
  // requires a turn to have run in its session — which is exactly how the run
  // got delegated.
  if (opts.subscribeRunUpdates || opts.subscribeJobComplete) {
    const offRunUpdates = opts.subscribeRunUpdates?.((update) => {
      const sessionId = sessionIdsByKey.get(update.parentSessionKey);
      // No open session for this key — a CLI- or gateway-spawned run. Its card
      // does not live here, so there is nothing to keep alive.
      if (!sessionId) return;
      chatService.broadcast(sessionId, {
        type: 'run.update',
        jobId: update.jobId,
        runner: update.runner,
        status: update.status,
        now: update.now,
        elapsedMs: update.elapsedMs,
        spendUsd: update.spendUsd,
        toolCount: update.toolCount,
      });
    });
    if (offRunUpdates) disposers.push('run-update subscription', offRunUpdates);

    const offJobComplete = opts.subscribeJobComplete?.((job) => {
      const sessionId = sessionIdsByKey.get(job.parentSessionKey);
      if (!sessionId) return;
      const text = formatRunHandBack({
        runner: job.runner ?? 'ethos',
        label: job.label,
        status: job.status,
        summary: job.summary,
        error: job.error,
        spendUsd: job.spendUsd,
        elapsedMs:
          job.startedAt !== undefined && job.finishedAt !== undefined
            ? job.finishedAt - job.startedAt
            : undefined,
      });
      if (!text) return;
      void chatService.handBack(sessionId, text).catch((err) => {
        console.warn(
          `[chat] completion hand-back failed for job ${job.id}: ${err instanceof Error ? err.message : String(err)}`,
        );
      });
    });
    if (offJobComplete) disposers.push('job-complete subscription', offJobComplete);
  }

  // E3 — improvement fork SSE. When the wiring layer's setOnSkillProposed
  // setter is threaded through, register a callback that broadcasts an
  // `evolve.skill_pending` push event to every connected session. The web
  // UI picks this up to surface the review-queue badge.
  opts.setOnSkillProposed?.((skillId, personalityId) => {
    if (!live) return;
    chatService.broadcastAll({
      type: 'evolve.skill_pending',
      skillId,
      personalityId,
      proposedAt: new Date().toISOString(),
    });
  });

  opts.setOnSkillApplied?.((skillId, personalityId) => {
    if (!live) return;
    chatService.broadcastAll({
      type: 'evolve.skill_applied',
      skillId,
      personalityId,
      appliedAt: new Date().toISOString(),
    });
  });

  // memory-experience §3.3 — proactive-capture notice. Capture runs AFTER the
  // turn's chat stream closes (queued post-`done`), so it can't ride the turn
  // SSE as an AgentEvent — broadcast it as its own push event, scoped to the
  // capturing session. Gated by `display.memory_notices` (default on).
  if (opts.onMemoryCaptured && opts.memoryNoticesEnabled !== false) {
    const offCaptured = opts.onMemoryCaptured((n) => {
      chatService.broadcast(n.sessionId, { type: 'memory.captured', summary: n.summary });
    });
    disposers.push('memory-captured listener', offCaptured);
  }

  // Every loop turns run on — the main one, a team loop (D4), or the loop
  // onboarding boots later (`bindAgentLoop`) — gets the same per-loop web hooks
  // through this ONE function: its notification router, session key ↔ id tracking
  // (clarify + run hand-back need it), its clarify presenter, and the web
  // approval hook. Called above for a ready main loop (a hoisted declaration),
  // from the team registry's `onCreate`, and from `bindAgentLoop`.
  //
  // Not re-wired for team loops: `opts.dangerPredicate` learns each session's
  // personality from `session_start` on the registries it was BUILT with (the
  // main loop's), so on a team loop an unknown session falls back to the
  // predicate's `manual` default — it asks, never applies another
  // personality's `approvalMode: 'off'`. The realtime voice tier and the
  // batch `voice.runTurn` RPC stay on the main loop (their tool registry and
  // hooks are bound at construction).
  function wireTurnLoop(
    loop: AgentLoop,
    router: import('@ethosagent/types').NotificationRouter | undefined,
  ): void {
    if (router) wireNotificationRouter(loop, router);
    trackSessionKeys(loop);
    if (loop.clarifyBridge) presentClarify(loop.clarifyBridge);
    registerApprovalHook(loop);
  }

  const app = createRoutes({
    tokens,
    admin: webAdmin,
    webSessions,
    verifyCookie: verifyAuthCookie,
    services: {
      sessions: sessionsService,
      chat: chatService,
      personalities: personalitiesService,
      recipes: recipesService,
      catalog: catalogService,
      config: configService,
      onboarding: onboardingService,
      approvals: approvalsService,
      // A getter, read per request (routes/rpc.ts copies the container with
      // Object.assign): during onboarding the bridge arrives with `bindAgentLoop`.
      get clarifyBridge() {
        return agentLoop.clarifyBridge;
      },
      cron: cronService,
      skills: skillsService,
      evolver: evolverService,
      goals: goalsService,
      mesh: meshService,
      memory: memoryService,
      plugins: pluginsService,
      mcp: mcpService,
      platforms: platformsService,
      roomPolicies: roomPoliciesService,
      lab: labService,
      kanban: kanbanService,
      teams: teamsService,
      tasks: tasksService,
      completions: completionsService,
      debug: debugService,
      apiKeys: apiKeysService,
      shares: share.service,
      worlds: worldsService,
      digest: digestService,
      documents: documentsService,
      modelRegistry: modelRegistryService,
      decisions: decisionsService,
      namedSecrets: namedSecretsService,
      credentials: credentialsService,
      keys: keysService,
      backup: backupService,
      execution: executionService,
      desktop: desktopService,
      toolSettings: toolSettingsService,
      voice: voiceService,
      voiceLaneMode: voiceLaneModeService,
      satellites: satelliteRegistry,
      wakeRoutes: wakeRoutesService,
      deliveries: deliveriesService,
      usage: new UsageService(opts.sessionStore),
      outbox: outboxService,
      learning: learningService,
      amendments: amendmentsService,
      initiatives: initiativesService,
      calls: callsService,
      observedChats: observedChatsService,
      toolRegistry: opts.toolRegistry,
      dashboards: dashboardsService,
      pluginLoader: opts.pluginLoader,
      agentLoop,
      systemBus,
      ...(opts.a2aPeering ? { a2aPeering: opts.a2aPeering } : {}),
      ...(opts.a2aControl ? { a2aControl: opts.a2aControl } : {}),
      ...(opts.activityHistoryFn ? { activityHistory: opts.activityHistoryFn } : {}),
    },
    ...(opts.allowedOrigins ? { allowedOrigins: opts.allowedOrigins } : {}),
    ...(opts.secureCookie !== undefined ? { secureCookie: opts.secureCookie } : {}),
    ...(opts.trustProxy !== undefined ? { trustProxy: opts.trustProxy } : {}),
    ...(opts.webDist ? { webDist: opts.webDist } : {}),
    ...(opts.apiKeys ? { apiKeys: opts.apiKeys } : {}),
    ...(opts.listTeams ? { listTeams: opts.listTeams } : {}),
    ...(opts.webBaseUrl ? { webBaseUrl: opts.webBaseUrl } : {}),
    ...(opts.metricsTextFn ? { metricsTextFn: opts.metricsTextFn } : {}),
    ...(opts.recordHttpRequest ? { recordHttpRequest: opts.recordHttpRequest } : {}),
    ...(opts.cronFireTrigger ? { cronFireTrigger: opts.cronFireTrigger } : {}),
    ...(opts.idempotencyStore ? { idempotencyStore: opts.idempotencyStore } : {}),
    ...(opts.corsOrigins ? { corsOrigins: opts.corsOrigins } : {}),
    // Built-in cookie modules (lib/builtin-route-modules.ts) and the public share page
    // mount through the same reviewable seam, BEFORE the static `/*` catch-all.
    routeModules: [
      ...(opts.routeModules ?? []),
      ...(nodeLane ? [nodeLane.routeModule] : []),
      ...builtinRouteModules({
        documents: documentsService,
        backup: backupService,
        personalities: personalitiesService,
        desktop: desktopService,
      }),
      ...share.routeModules,
    ],
    storage,
    secrets,
  });

  // Dashboard panel refresh — driven by the cron extension's schedule engine
  // via the extension-owned scheduler (replaces the old hand-rolled `isCronDue`
  // + `setInterval` poller). Each prompt refresh runs as an ephemeral session
  // (the throwaway chat session is GC'd via the shared session store).
  //
  // Registered LAST, so it is released FIRST: its sweep writes to dashboards.db
  // and runs turns on the loop, and both must still be there while `stop()`
  // cancels and awaits it.
  const startRefreshScheduler = (): void => {
    const scheduler = new DashboardRefreshScheduler({
      dashboards: dashboardsService,
      agentLoop,
      pluginLoader: opts.pluginLoader,
      sessions: opts.sessionStore,
    });
    scheduler.start();
    loopReleases.push('dashboard refresh scheduler', () => scheduler.stop());
  };
  // Onboarding starts it in `bindAgentLoop` instead: with no loop bound, a due
  // prompt panel would ask the host to boot on every tick and get an error back.
  if (!loopPending) startRefreshScheduler();
  // Onboarding: what `bindAgentLoop` registers is released from this slot —
  // where a ready loop's scheduler sits, so after the chat turns are closed and
  // approvals settled below, as for a ready loop.
  let bindReleases: DisposerStack | undefined;
  if (loopPending) disposers.push('bound agent loop', () => bindReleases?.dispose());

  // Stop accepting work — registered LAST, so these run FIRST on dispose.
  // The chat turns this surface started are aborted and awaited (bounded) so
  // the loop they run on can be disposed right after; before that, every
  // still-suspended approval is denied + audited, because a turn parked on an
  // approval would otherwise not unwind. Hosts already call
  // `forceSettleApprovals` first; a second settle finds nothing pending.
  disposers.push('chat turns', () => chatService.close());
  disposers.push('approvals', () => approvalsService.forceSettleAll());
  disposers.push('single-slot callbacks', () => {
    live = false;
  });

  return {
    app,
    chatService,
    systemBus,
    voiceSocket,
    satelliteSocket,
    takeoverSocket,
    desktopSocket,
    ...(nodeLane ? { nodeSocket: nodeLane.socket } : {}),
    forceSettleApprovals: () => approvalsService.forceSettleAll(),
    closeChat: () => chatService.close(),
    pendingApprovalCount: () => approvalsService.pendingCount(),
    dispose: () => disposers.dispose(),
    bindAgentLoop: (loop, extras = {}) => {
      // A boot that finishes after this surface was released has nothing to
      // wire into: its registrations would outlive the dispose that owns them.
      if (!live) return async () => {};
      if (!loopPending || boundLoop) {
        throw new Error('createWebApi: an agent loop is already wired to this surface');
      }
      const releases = new DisposerStack();
      const constructionPredicate = dangerPredicate;
      loopReleases = releases;
      try {
        boundLoop = loop;
        if (extras.dangerPredicate) dangerPredicate = extras.dangerPredicate;
        if (extras.mcpManager) bound.mcpManager = extras.mcpManager;
        if (extras.executionBackends) bound.executionBackends = extras.executionBackends;
        if (extras.skillsInjector) bound.skillsInjector = extras.skillsInjector;
        if (extras.refreshPersonalities) bound.refreshPersonalities = extras.refreshPersonalities;
        if (extras.amendments) bound.amendments = extras.amendments;
        releases.push('bound loop surfaces', () => {
          bound.mcpManager = undefined;
          bound.executionBackends = undefined;
          bound.skillsInjector = undefined;
          bound.refreshPersonalities = undefined;
          bound.amendments = undefined;
        });
        wireMainLoop(loop, extras.notificationRouter);
        startRefreshScheduler();
      } catch (err) {
        // All or nothing: undo what this bind registered and leave the surface
        // bindable, so the host's next boot does not hit "already wired".
        boundLoop = undefined;
        dangerPredicate = constructionPredicate;
        void releases.dispose().catch(() => {});
        throw err;
      } finally {
        loopReleases = disposers;
      }
      bindReleases = releases;
      return async () => {
        if (bindReleases !== releases) return;
        bindReleases = undefined;
        boundLoop = undefined;
        dangerPredicate = constructionPredicate;
        await releases.dispose();
      };
    },
    notifyChannelDigest: (digest) => {
      const truncation =
        digest.omittedCount && digest.omittedCount > 0 && digest.usedCount !== undefined
          ? `\nshowing ${digest.usedCount} of ${digest.usedCount + digest.omittedCount}`
          : '';
      // The count `broadcastAll` returns is the delivery answer, not a
      // statistic — see the field's doc on `CreateWebApiResult`.
      const recipients = chatService.broadcastAll({
        type: 'notification',
        message: `${digest.laneKey}\n${digest.summary}${truncation}`,
        source: 'channel-digest',
      });
      return { recipients };
    },
  };
}

export { type ChatDefaults, ChatService } from './features/chat/service';
export { type TeamLoopHandle, TeamLoopRegistry } from './features/chat/team-loops';
export { type CookieVerifier, createCookieVerifier } from './middleware/cookie-verifier';
// Re-exports so boot code can read tokens / inspect contract surfaces directly.
export type { WakeRoute, WakeRoutingTable } from './repositories/config.repository';
export { WebAdminRepository } from './repositories/web-admin.repository';
export { WebSessionStore } from './repositories/web-session.store';
export {
  resolveWebTokenEnv,
  WebTokenEnvError,
  WebTokenRepository,
} from './repositories/web-token.repository';
export type { RouteModule } from './routes/route-module';
export { setWhatsAppPairingCode, setWhatsAppQr } from './routes/setup-whatsapp';
export type { AmendmentReader } from './services/amendments.service';
export type { DangerPredicate, DangerReason } from './services/approval-hook';
export { IdempotencyStore } from './stores/idempotency-store';
// The satellite lane, exported so a host that OWNS a satellite client can be
// tested against the code that actually receives its frames rather than
// against a fixture — see `apps/ethos/src/__tests__/listen-satellite-e2e.test.ts`.
export type { SatelliteLaneDeps, SatelliteLaneLimits } from './voice/satellite-lane';
export { SatelliteRegistry } from './voice/satellite-registry';
export { createSatelliteSocket, type SatelliteSocket } from './voice/satellite-socket';
