import type { ToolRegistry } from '@ethosagent/types';
import { contract } from '@ethosagent/web-contracts';
import type { AgentLoop, ClarifyBridge } from '@ethosagent/wiring';
import { implement } from '@orpc/server';
import type { ChatService } from '../features/chat/service';
import type { DebugService } from '../features/debug/service';
import type { SessionsService } from '../features/sessions/service';
import type { ShareService } from '../features/share/service';
import type { AmendmentsService } from '../services/amendments.service';
import type { ApiKeysService } from '../services/api-keys.service';
import type { ApprovalsService } from '../services/approvals.service';
import type { BackupService } from '../services/backup.service';
import type { CallsService } from '../services/calls.service';
import type { CatalogService } from '../services/catalog.service';
import type { ConfigService } from '../services/config.service';
import type { CredentialsService } from '../services/credentials.service';
import type { CronService } from '../services/cron.service';
import type { DashboardsService } from '../services/dashboards.service';
import type { DecisionsService } from '../services/decisions.service';
import type { DeliveriesService } from '../services/deliveries.service';
import type { DesktopService } from '../services/desktop.service';
import type { DigestService } from '../services/digest.service';
import type { DocumentsService } from '../services/documents.service';
import type { EvalSuiteService } from '../services/eval-suite.service';
import type { EvolutionService } from '../services/evolution.service';
import type { EvolverService } from '../services/evolver.service';
import type { ExecutionService } from '../services/execution.service';
import type { ExperienceService } from '../services/experience.service';
import type { GoalReviewWebService } from '../services/goal-review.service';
import type { GoalsService } from '../services/goals.service';
import type { InitiativesService } from '../services/initiatives.service';
import type { KanbanService } from '../services/kanban.service';
import type { KeysService } from '../services/keys.service';
import type { LabService } from '../services/lab.service';
import type { LearningService } from '../services/learning.service';
import type { McpService } from '../services/mcp.service';
import type { MemoryService } from '../services/memory.service';
import type { MeshService } from '../services/mesh.service';
import type { MissionsService } from '../services/missions.service';
import type { ModelRegistryService } from '../services/model-registry.service';
import type { NamedSecretsService } from '../services/named-secrets.service';
import type { ObservedChatsService } from '../services/observed-chats.service';
import type { OnboardingService } from '../services/onboarding.service';
import type { OutboxService } from '../services/outbox.service';
import type { PersonalitiesService } from '../services/personalities.service';
import type { PlatformsService } from '../services/platforms.service';
import type { PluginLoader, PluginsService } from '../services/plugins.service';
import type { RecipesService } from '../services/recipes.service';
import type { RoomPolicyService } from '../services/room-policy.service';
import type { SandboxesService } from '../services/sandboxes.service';
import type { SkillsService } from '../services/skills.service';
import type { TasksService } from '../services/tasks.service';
import type { ToolSettingsService } from '../services/tool-settings.service';
import type { UsageService } from '../services/usage.service';
import type { VoiceService } from '../services/voice.service';
import type { VoiceLaneModeService } from '../services/voice-lane-mode.service';
import type { WakeRoutesService } from '../services/wake-routes.service';
import type { WorldsService } from '../services/worlds.service';
import type { SatelliteRegistry } from '../voice/satellite-registry';

// Shared context type for every oRPC handler in the web-api. Each namespace
// file imports `os` from here (not from `@orpc/server` directly) so TypeScript
// sees one consistent context shape across the merged router.
//
// Adding a service: add the field here, register it in `createWebApi` →
// `createRoutes` → `RpcRoutesOptions.services`, and the new namespace's
// handlers can reach it via `({ context }) => context.<name>`.

export interface RpcContext {
  sessions: SessionsService;
  chat: ChatService;
  debug: DebugService;
  personalities: PersonalitiesService;
  config: ConfigService;
  onboarding: OnboardingService;
  approvals: ApprovalsService;
  /** Bridge backing the `clarify` tool — undefined when the loop has none. */
  clarifyBridge?: ClarifyBridge;
  cron: CronService;
  skills: SkillsService;
  evolver: EvolverService;
  goals: GoalsService;
  /** Approval of a goal's drafted checks; composed by wiring (D4). Absent → `goals.checks.*` answer NOT_CONFIGURED. */
  goalReview?: GoalReviewWebService;
  mesh: MeshService;
  memory: MemoryService;
  plugins: PluginsService;
  mcp: McpService;
  /** One-click use-case bundles. Not optional: the catalog is in-repo, so the
   *  gallery renders in every deployment. */
  recipes: RecipesService;
  /** The unified catalog index (read-only; installs arrive in Phase 3). */
  catalog: CatalogService;
  platforms: PlatformsService;
  /** Per-room prompt and policy editor (Communications → Rooms). */
  roomPolicies: RoomPolicyService;
  /** Initiative engine: settings.yaml, the constitution block, ledger reads and decisions. */
  initiatives: InitiativesService;
  /** Missions: ledger reads, state changes, charter save, settings, setup check. Owner cookie only. */
  missions: MissionsService;
  /** Harness evolution (plan 05 F2): the tree, metrics, send and restore. */
  evolution: EvolutionService;
  lab: LabService;
  /** Read-only eval suite views over `evals.db` (plan 02 G1). Not optional: with no `evals.db` it
   *  answers empty (no runs), which is a state, not an absence, and never creates the file. */
  evalSuite: EvalSuiteService;
  kanban: KanbanService;
  teams: import('../services/teams.service').TeamsService;
  tasks: TasksService;
  apiKeys: ApiKeysService;
  /** Cookie-only share-link management (plan share-links D12). */
  shares: ShareService;
  /** The owner's world-model surface (plan world-model 7.2); cookie-only, answers NOT_CONFIGURED when `world.enabled` is off. */
  worlds: WorldsService;
  experience: ExperienceService;
  digest: DigestService;
  /** Browse / delete files under a personality's declared workdir. */
  documents: DocumentsService;
  /** Settings → Models: the registry listing, its immediate-save writes and the
   *  on-demand probe (T1.24, T2.2). Not optional: on a deployment with no
   *  registry it lists nothing and a test answers `unconfigured`, which is a
   *  state, not an absence. */
  modelRegistry: ModelRegistryService;
  /** Settings → Models › decision models: the decision provider's key, its
   *  read-only site modes and the on-demand test. Not optional: with no
   *  `decisions.*` keys it lists the provider unconfigured, which is a state,
   *  not an absence. */
  decisions: DecisionsService;
  /** Global named-secrets vault manager (Phase 2). */
  namedSecrets: NamedSecretsService;
  /** Stored logins for `browser_fill_credential` (reach-and-containment §4.2). */
  credentials: CredentialsService;
  /** Masked inventory of the whole secrets vault, by category. */
  keys: KeysService;
  /** Generic per-personality tool settings (Phase 2). */
  toolSettings: ToolSettingsService;
  /** Local `~/.ethos` archives: status, create, identity-only restore. */
  backup: BackupService;
  /** Live view and take-over of the computer-use desktop (plan 08 Task 6.3). Not optional: with no
   *  registry it answers `session_unavailable`, which is a state, not an absence. */
  desktop: DesktopService;
  /** The remote execution target: uncached reachability, and whether the ssh
   *  backend resolves at all. Not optional — it answers `not_configured` on a
   *  deployment with no remote target, which is a state, not an absence. */
  execution: ExecutionService;
  /** The operator's sandbox view (plan 08 Task 1.5.4). Not optional: with no borrowed runtime
   *  `list`/`health` answer `live: false` and the rest `NOT_CONFIGURED`. */
  sandboxes: SandboxesService;
  toolRegistry?: ToolRegistry;
  dashboards?: DashboardsService;
  pluginLoader?: PluginLoader;
  agentLoop?: AgentLoop;
  voice?: VoiceService;
  /** Durable per-conversation voice mode, shared with the gateway's lanes.
   *  Not optional: it needs no provider, only Storage. */
  voiceLaneMode: VoiceLaneModeService;
  /** Read-only delivery-obligation ledger view. Not optional: it degrades to
   *  zeros when the gateway has never run. */
  deliveries: DeliveriesService;
  /** Spend and tokens over a window (`usage.summary`, U3). Not optional: a
   *  session store with no aggregation answers zeros. */
  usage: UsageService;
  /** The personality approval queue — read, and the human's decisions. Not
   *  optional: it reports an empty queue (opening nothing) where no gated
   *  personality has ever proposed a publication. Decisions only; the gateway
   *  process does the publishing. */
  outbox: OutboxService;
  /** The learning review inbox — list, scorecards, and the human's decisions
   *  (plan `trust-before-reach.md` Part 4, L-T8). Not optional: it answers an
   *  empty inbox where nothing was ever proposed. */
  learning: LearningService;
  /** Personality self-amendments, READ-ONLY (plan personality-memory-boundary
   *  G2, D30). Not optional: with no loop behind it (onboarding) it answers
   *  `NOT_CONFIGURED` rather than an empty list. */
  amendments: AmendmentsService;
  /** Connected wake satellites + the pushed routing table. Absent in
   *  deployments with no satellite lane — the RPCs then report an empty house
   *  rather than throwing at a Settings page. */
  satellites?: SatelliteRegistry;
  /** Read-only telephony call history. Absent in deployments with no call log —
   *  `voice.calls.*` then reports an empty list, which the UI renders as an
   *  empty state rather than an error. */
  calls?: CallsService;
  /** Read-only lane summaries for the rooms bots observe. Not optional: it
   *  reports an empty house — never a throw — when no gateway has ever
   *  recorded one, which is what the Communications empty state renders. */
  observedChats: ObservedChatsService;
  /** Read / replace the wake-phrase → personality table. Not optional: the
   *  editor must render (empty) even where no satellite lane is mounted. */
  wakeRoutes: WakeRoutesService;
  /** A2A peering service (from `@ethosagent/wiring`) — shared with the live
   *  `/a2a` handshake so the admin RPC and the trust decisions are one source
   *  of truth (plan §12). Absent in non-serve contexts. */
  a2aPeering?: import('@ethosagent/wiring').A2aPeeringService;
  /** Runtime A2A enable/disable control — the Settings toggle flips the same
   *  live gate the route modules and the `a2a_send` tool consult. Absent in
   *  non-serve contexts. */
  a2aControl?: import('../routes/route-module').A2aControl;
  /** Durable activity history from the observability store, backing
   *  `activity.history`. Absent where no observability store is wired — the RPC
   *  then returns an empty page. */
  activityHistory?: import('../routes/index').ActivityHistoryFn;
}

export const os = implement(contract).$context<RpcContext>();
