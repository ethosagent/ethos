import { dirname, join } from 'node:path';
import { resolveWorld } from '@ethosagent/config';
import {
  createSpokenStyleInjector,
  type DefaultToolRegistry,
  personalityAssetDir,
  privateChatSetFrom,
  SessionManager,
} from '@ethosagent/core';
import { inspectDockerImage, probeDockerInfo, pullDockerImage } from '@ethosagent/execution-docker';
import type { GoalRunner } from '@ethosagent/goal-runner';
import { SQLiteGoalStore } from '@ethosagent/goal-store';
import { autonomyTier, KanbanStore } from '@ethosagent/kanban-store';
import type { RouteFactFn } from '@ethosagent/memory-capture';
import type { PendingNotify, PendingNotifyQueue } from '@ethosagent/notify-queue';
import { SQLiteNotifyQueue } from '@ethosagent/notify-queue';
import {
  platformId as discordId,
  platformPrompt as discordPrompt,
} from '@ethosagent/platform-discord/format';
import {
  platformId as emailId,
  platformPrompt as emailPrompt,
} from '@ethosagent/platform-email/format';
import {
  platformId as slackId,
  platformPrompt as slackPrompt,
} from '@ethosagent/platform-slack/format';
import {
  platformId as telegramId,
  platformPrompt as telegramPrompt,
} from '@ethosagent/platform-telegram/format';
import {
  platformId as whatsappId,
  platformPrompt as whatsappPrompt,
} from '@ethosagent/platform-whatsapp/format';
import { sanitize as sanitizeInjection } from '@ethosagent/safety-injection';
import { createSkillProposeTool } from '@ethosagent/skill-evolver';
import type { SkillsInjector, UniversalScanner } from '@ethosagent/skills';
import { compose as composeSkills } from '@ethosagent/skills/compose';
import { FsStorage } from '@ethosagent/storage-fs';
import { createEngineAskTool } from '@ethosagent/tools-answer-engines';
import type { CredentialFillAuditEvent } from '@ethosagent/tools-browser';
import { compose as composeBrowser } from '@ethosagent/tools-browser/compose';
import { compose as composeCode } from '@ethosagent/tools-code/compose';
import { compose as composeCron } from '@ethosagent/tools-cron/compose';
import { buildApplyRemedyTool, buildDebugTools, buildDiagnoseTool } from '@ethosagent/tools-debug';
import { createFileTools } from '@ethosagent/tools-file';
import { createGoalTools } from '@ethosagent/tools-goals';
import { createImageTools } from '@ethosagent/tools-image';
import { compose as composeInteractive } from '@ethosagent/tools-interactive/compose';
import {
  type AutonomyTierOf,
  createCheckProbe,
  createCompletionVerifier,
  createKanbanRoleGateHook,
  registerPostmortemHandler,
} from '@ethosagent/tools-kanban';
import { compose as composeKanban } from '@ethosagent/tools-kanban/compose';
import { loadMcpConfig, McpManager } from '@ethosagent/tools-mcp';
import { createMeetingTools } from '@ethosagent/tools-meeting';
import { createTeamMemoryTools, isSafeTopicKey } from '@ethosagent/tools-memory';
import type { MessagingSendFn, OutboxGate } from '@ethosagent/tools-messaging';
import { compose as composeMessaging } from '@ethosagent/tools-messaging/compose';
import {
  createProposeSelfAmendmentTool,
  createTeamDesignTools,
} from '@ethosagent/tools-personality-design';
import { compose as composePersonalityDesign } from '@ethosagent/tools-personality-design/compose';
import { createProcessGuardHook, isAlive } from '@ethosagent/tools-process';
import { compose as composeProcess } from '@ethosagent/tools-process/compose';
import { createRedditSearchTool, createRedditThreadTool } from '@ethosagent/tools-reddit';
import { createSandboxInspectTool } from '@ethosagent/tools-sandbox';
import { createGscQueriesTool, createGscSitesTool } from '@ethosagent/tools-search-console';
import { compose as composeSkillsTools } from '@ethosagent/tools-skills/compose';
import {
  createLinkedInSearchTool,
  createQuoraSearchTool,
  createRedditWebSearchTool,
  createYouTubeCommentsTool,
  createYouTubeSearchTool,
} from '@ethosagent/tools-social-search';
import { createTerminalGuardHook, createTerminalTools } from '@ethosagent/tools-terminal';
import { createThinkDeeperTool } from '@ethosagent/tools-tier';
import { compose as composeTodo } from '@ethosagent/tools-todo/compose';
import { buildCardTools, buildUiTools, createUiGuidanceInjector } from '@ethosagent/tools-ui';
import { createVoiceTools } from '@ethosagent/tools-voice';
import { compose as composeWatchers } from '@ethosagent/tools-watchers/compose';
import { compose as composeWorld } from '@ethosagent/tools-world/compose';
import { createXSearchTool } from '@ethosagent/tools-x-search';
import type {
  Constitution,
  ContextInjector,
  ExecutionBackend,
  ExecutionBackendConfig,
  ExecutionBackendRegistry,
  ExecutionPosture,
  ExecutionRouter,
  HookRegistry,
  InjectionResult,
  LLMProvider,
  LLMProviderRegistry,
  Logger,
  MemoryContext,
  MemoryEntryRef,
  MemoryProvider,
  PersonalityConfig,
  PersonalityRegistry,
  PromptContext,
  SecretsResolver,
  Skill,
  Storage,
  Tool,
  TurnAuditor,
  UsageSourceKind,
} from '@ethosagent/types';
import { WorldCaptureRouter } from '@ethosagent/world-service';
import { createAmendmentIntake } from './amendments';
import { registerRiskClassifiers } from './approval-seams';
import type { InfrastructureResult } from './build-infrastructure';
import { composeDesktop } from './compose-desktop';
import { composeInitiativeChat } from './compose-initiatives';
import { hasHostApprovalGate, TERMINAL_CHECKED_TOOLS } from './danger-predicate';
import type { DisposerStack } from './disposer-stack';
import { dockerNoteInjector } from './docker-prompt-note';
import { resolveExecRefusal, withSandboxRoutingHint } from './exec-refusal';
import { ensureFsReachDirs } from './fs-reach-dirs';
import { goalRoomAudience } from './goal-audience';
import {
  composeGrounding,
  createCheckRunExec,
  type GroundingMemoryConsult,
  kanbanChecksEnabled,
} from './grounding';
import type { CreateAgentLoopOptions, WiringConfig, WiringProfile } from './index';
import type { InitiativeEnablement, LazyInitiativeStore } from './initiatives';
import { resolveKanbanDbPath } from './kanban-path';
import {
  freezeLatestUserTurnCase,
  learningPendingSkillsPort,
  learningSubmitPort,
} from './learning-pipeline';
import { createTeamMemoryProvider } from './memory-backend';
import { loadMessagingAllowlist } from './messaging-allowlist';
import { MODEL_CATALOG } from './model-catalog';
import { fetchManifest, loadModelCatalog, manifestToEntries } from './model-catalog-loader';
import { processNodeHub, registerNodeTools } from './nodes';
import { planRemedyFix } from './remedy-fixers';
import {
  type ContainerizedDetectionInput,
  constitutionForbidsLocal,
  formatSshTarget,
  hasExecTool,
  resolveExecutionPosture,
} from './resolve-execution-posture';
import { type DiagnoseRuntimeDeps, diagnoseRuntime } from './runtime-diagnostics';
import { createSandboxInspectPort } from './sandbox-inspect';
import { sandboxNoteInjector } from './sandbox-prompt-note';
import { sandboxRouteBackend } from './sandbox-workload-router';
import { applySkillPassthrough, deriveSkillPassthrough } from './skill-passthrough';
import { toolFailureGuidanceInjector } from './tool-failure-guidance';
import type { WiringContext } from './types';
import { scanUiTemplates } from './ui-templates';
import type { UsageMeter } from './usage-meter';
import { createExecRouted, type ExecRouted } from './variant-sandbox';
import { resolveSipTrunkClient } from './voice-stack';
import { worldBuildBindings } from './world-build-bindings';
import { createWorldRuntime, type WorldRuntime } from './worlds';

export { resolveExecRefusal } from './exec-refusal';

// ---------------------------------------------------------------------------
// WEB_PROMPT — kept here since platformPrompts is also assembled here
// ---------------------------------------------------------------------------

const WEB_PROMPT = `## Output format — Web UI

You are responding in a web application with rich markdown rendering. Follow these rules:

- Use full GitHub-flavoured markdown: **bold**, *italic*, # headers, ## subheaders,
  bullet lists (- or *), numbered lists, \`inline code\`, \`\`\`code blocks\`\`\`, tables,
  and horizontal rules (---).
- Structure multi-part answers with ## headers. Use ### for sub-sections.
- Use tables for comparisons with 3+ attributes.
- Code blocks must include the language identifier: \`\`\`typescript.
- Links: [text](url). Images: ![alt](url) when relevant.
- Aim for visual hierarchy — readers scan before they read.
- Length is not constrained by platform. Match depth to complexity.
- Use > blockquotes for direct quotations or highlighted callouts.`;

export const platformPrompts = new Map<string, string>([
  [slackId, slackPrompt],
  [telegramId, telegramPrompt],
  [discordId, discordPrompt],
  [emailId, emailPrompt],
  [whatsappId, whatsappPrompt],
  ['web', WEB_PROMPT],
]);

// ---------------------------------------------------------------------------
// Team memory helpers
// ---------------------------------------------------------------------------

/** Validates that a team name contains only safe characters. */
export function isSafeTeamName(name: string): boolean {
  return /^[a-zA-Z0-9_-]+$/.test(name);
}

const TEAM_MEMORY_BOOTSTRAP_TOPICS = [
  { key: 'onboarding', placeholder: '# Onboarding\n' },
  { key: 'decisions', placeholder: '# Decisions\n' },
] as const;

/**
 * Seed empty topic files via the team memory provider if no .md files exist
 * yet. Called once at AgentLoop wiring time so agents always see at least the
 * bootstrap topics in the lazy index.
 */
export async function seedTeamMemory(teamMemory: MemoryProvider, teamName: string): Promise<void> {
  const seedCtx: MemoryContext = {
    scopeId: `team:${teamName}`,
    sessionId: 'seed',
    sessionKey: 'seed',
    platform: 'cli',
    workingDir: '',
  };
  try {
    const refs = await teamMemory.list(seedCtx);
    if (refs.length === 0) {
      for (const topic of TEAM_MEMORY_BOOTSTRAP_TOPICS) {
        await teamMemory.sync(
          [{ action: 'add', key: `${topic.key}.md`, content: topic.placeholder }],
          seedCtx,
        );
      }
    }
  } catch {
    // Non-fatal — team memory still works; agents just won't see bootstrap topics in the index.
  }
}

/**
 * ContextInjector that injects a short list of available team memory topics
 * into the system prompt at session start. Uses lazy mode — only topic names
 * are injected; content is loaded on demand via team_memory_read.
 */
export function createTeamMemoryIndexInjector(
  teamMemory: MemoryProvider,
  teamName: string,
): ContextInjector {
  return {
    id: `team-memory-index:${teamName}`,
    priority: 70,

    async inject(ctx: PromptContext): Promise<InjectionResult | null> {
      // A shared turn (`isDm: false`) makes no `team:` call at all — a group
      // chat's members are not the team (plan personality-memory-boundary
      // G1-1/D4). Pinned by `__tests__/team-memory-index.test.ts`.
      if (!ctx.isDm) return null;
      const memCtx: MemoryContext = {
        scopeId: `team:${teamName}`,
        sessionId: ctx.sessionId,
        sessionKey: ctx.sessionKey,
        platform: ctx.platform,
        workingDir: ctx.workingDir ?? '',
      };

      let refs: MemoryEntryRef[];
      try {
        refs = await teamMemory.list(memCtx);
      } catch {
        return null;
      }

      // Filter to safe, non-USER topic keys only.
      const topics = refs
        .filter((r) => r.key !== 'USER.md' && isSafeTopicKey(r.key))
        .map((r) => r.key.replace(/\.md$/i, ''));

      if (topics.length === 0) return null;

      const lines = topics.map((t) => `- ${t}`).join('\n');
      return {
        content: `Team memory topics available (call team_memory_read to load):\n${lines}`,
        position: 'append',
      };
    },
  };
}

/**
 * ContextInjector that surfaces passive `notify`-mode board deliveries (Lane
 * C, kanban-hooks-notify-parity, D6). A `notify`-mode `/notify` call does not
 * force a turn — it has nowhere else to land — so it is written to the
 * pending-notify queue instead, and this injector is what surfaces it: on
 * every turn it reads whatever is pending for `ctx.personalityId` on this
 * team's board and marks it consumed in the same call, so a row is delivered
 * exactly once, at the assignee's own next turn. Read-and-consume happens at
 * INJECT TIME per D6's resolution, not on a separate poll.
 *
 * Priority sits just above `team-memory-index`'s 70 so a pending notify reads
 * as the more time-sensitive of the two dynamic-tail sections.
 */
export function createPendingNotifyInjector(
  queue: PendingNotifyQueue,
  teamName: string,
): ContextInjector {
  return {
    id: `pending-notify:${teamName}`,
    priority: 71,

    async inject(ctx: PromptContext): Promise<InjectionResult | null> {
      if (!ctx.personalityId) return null;
      // A shared turn (`isDm: false`) neither shows nor CONSUMES board notices;
      // they stay queued for the next private turn (plan
      // personality-memory-boundary D4). Pinned by
      // `__tests__/pending-notify-injector.test.ts`.
      if (!ctx.isDm) return null;

      let rows: PendingNotify[];
      try {
        rows = await queue.readAndConsume(teamName, ctx.personalityId);
      } catch {
        return null;
      }
      if (rows.length === 0) return null;

      const lines = rows.map((r) => `- ${r.kind}${r.ref ? ` (${r.ref})` : ''}`).join('\n');
      const plural = rows.length === 1 ? 'notify' : 'notifies';
      return {
        content: `You have ${rows.length} unread board ${plural}:\n${lines}`,
        position: 'append',
      };
    },
  };
}

/**
 * N4 (ux-feedback-and-config-clarity) — a ticket bounced to `needs_revision`
 * is work waiting on someone, so a human channel is told, not only the
 * postmortem file. Copies the `goal_completed` sender shape
 * (`registerGoalNotifications` in `@ethosagent/goal-runner`): parse a
 * `platform:chatId` target, send one line with the reason.
 *
 * Limitation (repo rule 12): `AfterTicketRevisionPayload`
 * (packages/types/src/hooks.ts) carries no origin channel and the kanban
 * `Task` row stores none (`Task` in extensions/kanban-store) — unlike a goal,
 * whose own `origin` field is what `registerGoalNotifications` reads. So "the
 * ticket's origin channel" is not reachable from this seam. The closest
 * honest target is the ASSIGNEE personality's operator-configured messaging
 * allowlist (`<dataDir>/messaging.json`, the same `platform:chatId` entries
 * `send_message` may deliver to): the notice goes to its first channel-shaped
 * entry. No such entry (`'*'`, `cli`, `web`, or an empty list) means no
 * notice; a send refusal ("Gateway not active" outside gateway mode, or a
 * platform failure) is swallowed — this is a Void-hook side effect and must
 * never gate the revision transition itself.
 */
export function registerTicketRevisionNotifier(opts: {
  hooks: HookRegistry;
  send: MessagingSendFn;
  getAllowedTargets: (personalityId?: string) => string[];
}): () => void {
  const { hooks, send, getAllowedTargets } = opts;
  return hooks.registerVoid('after_ticket_revision', async (payload) => {
    let target: { platform: string; chatId: string } | undefined;
    for (const entry of getAllowedTargets(payload.assignee)) {
      const parsed = parseChannelTarget(entry);
      if (parsed) {
        target = parsed;
        break;
      }
    }
    if (!target) return;
    const shortId = payload.taskId.slice(0, 8);
    await send(
      target.platform,
      target.chatId,
      `Ticket ${shortId} needs revision — ${payload.reason}`,
    );
  });
}

/**
 * `'platform:chatId'` → parts; `null` for anything else (`cli`, `web`, `'*'`,
 * bare names). The same rule as the goal-runner's `parseChannelOrigin`.
 */
function parseChannelTarget(target: string): { platform: string; chatId: string } | null {
  if (target === 'web' || target === 'cli') return null;
  const idx = target.indexOf(':');
  if (idx < 1) return null;
  const chatId = target.slice(idx + 1);
  if (!chatId) return null;
  return { platform: target.slice(0, idx), chatId };
}

/**
 * Resolve any known personality's asset folder — the directory `files://`
 * addresses. Wiring owns this because it is the composition root: it holds the
 * personality registry, so `personalityAssetDir` (the one `fs_reach`
 * derivation) runs here and tools-ui is handed the answer instead of deriving
 * a path of its own.
 *
 * Resolved per call, never captured: the registry hot-reloads and a loop's
 * personality can change mid-session (`/personality`), so a `fs_reach.workdir`
 * edited on disk takes effect on the next turn.
 *
 * `undefined` when the personality is unknown, or when a declared workdir names
 * an unresolvable substitution variable (`EmptySubstitutionError` — turn setup
 * surfaces that; `files://` merely refuses).
 */
export function createAssetDirResolver(
  lookup: (personalityId: string) => PersonalityConfig | undefined,
  vars: { ethosHome: string; cwd: string },
): (personalityId: string) => string | undefined {
  return (personalityId) => {
    const personality = lookup(personalityId);
    if (!personality) return undefined;
    try {
      return personalityAssetDir(personality, {
        ethosHome: vars.ethosHome,
        self: personality.id,
        cwd: vars.cwd,
      });
    } catch {
      return undefined;
    }
  };
}

/**
 * Resolve any known personality's OWN directory — the one holding `SOUL.md`,
 * and beneath it the `ui/` Canvas templates `render_ui` reads.
 *
 * Distinct from the asset folder: assets follow `fs_reach` and may be
 * relocated anywhere, whereas templates are authored alongside the
 * personality's identity files and travel with it. `soulFile` is
 * `<dir>/SOUL.md`, populated by the loader for built-in and user
 * personalities alike, so `dirname` is the whole derivation.
 *
 * Resolved per call, never captured: the registry hot-reloads and a loop's
 * personality can change mid-session (`/personality`).
 *
 * `undefined` when the personality is unknown, or when it is config-only and
 * therefore has no `soulFile` — `render_ui` then refuses template mode rather
 * than guessing at a directory.
 */
export function createPersonalityDirResolver(
  lookup: (personalityId: string) => PersonalityConfig | undefined,
): (personalityId: string) => string | undefined {
  return (personalityId) => {
    const soulFile = lookup(personalityId)?.soulFile;
    return soulFile ? dirname(soulFile) : undefined;
  };
}

/**
 * ContextInjector that tells the agent about its personality asset folder —
 * the directory render tools reach through the `files://` URI scheme. The
 * advertised path is the one `createAssetDirResolver` yields, so the prompt
 * names the directory the tools actually resolve: the declared
 * `fs_reach.workdir` when there is one, else `<ethosHome>/personalities/<id>/files`.
 */
export function createPersonalityFilesInjector(
  personalityId: string,
  filesDir: string,
): ContextInjector {
  return {
    id: `personality-files:${personalityId}`,
    priority: 30,
    shouldInject(ctx: PromptContext): boolean {
      return ctx.personalityId === personalityId;
    },
    async inject(_ctx: PromptContext): Promise<InjectionResult | null> {
      return {
        content: `## Asset folder\nFiles at \`${filesDir}/\` are your persistent asset store. Reference them in render tools using the \`files://\` URI scheme — e.g. \`render_file({ src: "files://chart.png" })\`. Files you render from external paths (e.g. /tmp/) are automatically copied here.`,
      };
    },
  };
}

/**
 * D4 — the injector for an `ssh` posture that actually routes.
 *
 * A personality whose commands run on another machine is split down the middle,
 * and the model has to know exactly where the seam is: its shell is remote, its
 * files are local, and NOTHING confines the remote half. There is no remote
 * `fs_reach`, no denied-path floor, no mount set — the ssh backend provides
 * remote-host TRUST, not containment (review A3). That is a real property of
 * this deployment, so it is stated plainly rather than implied; an agent that
 * believes a path floor is protecting it will write commands as if one were.
 *
 * It follows the TURN's personality, not the one the process booted with, for
 * the same reason the route does. Booted as the remote personality, this
 * injector used to gate on that boot id — so every OTHER personality's turn was
 * told nothing while (before the routing fix) its commands went to the remote
 * box; booted as any other, a remote personality's turn was told nothing at
 * all. `resolveTarget` returns `undefined` for a personality whose execution
 * does not actually route remotely, and nothing is injected.
 *
 * Static per personality by construction (target and workdir come from operator
 * config, not from the turn), so the cached prompt prefix stays byte-identical
 * across a personality's turns.
 */
export function createRemoteExecutionInjector(opts: {
  resolveTarget: (
    personalityId: string,
  ) => Promise<{ target: string; remoteWorkdir?: string } | undefined>;
}): ContextInjector {
  return {
    id: 'remote-execution',
    priority: 30,
    shouldInject(ctx: PromptContext): boolean {
      return ctx.personalityId !== undefined;
    },
    async inject(ctx: PromptContext): Promise<InjectionResult | null> {
      if (ctx.personalityId === undefined) return null;
      const resolved = await opts.resolveTarget(ctx.personalityId);
      if (!resolved) return null;
      const where = resolved.remoteWorkdir
        ? `\`${resolved.remoteWorkdir}\` on the remote host`
        : 'the remote login directory';
      return {
        content: [
          '## Remote execution',
          `Your \`terminal\`, \`run_code\`, \`run_tests\` and \`lint\` tools run on the remote host \`${resolved.target}\` over ssh. They do NOT run on this machine.`,
          'There is NO path floor on that host: the remote side has no fs_reach allowlist and no denied-path list, so a command you run there can read or write anything the ssh login user can. Treat every remote command as unconfined and say what you are about to do before you do it.',
          'Your file tools (`read_file`, `write_file`, `list_directory`, and the rest) stay on THIS machine. The two halves see different filesystems: a file you write with `write_file` does not exist on the remote host, and a file a remote command creates cannot be read with `read_file`. Move bytes between them with explicit commands, never by assuming a shared path.',
          `Commands run in ${where} unless you pass an explicit \`cwd\`, which is a path on the REMOTE host.`,
          '`process_*` (background processes) is not routed over ssh and will refuse.',
        ].join('\n'),
      };
    },
  };
}

/**
 * The one implementation of the approval-outbox gate (O-T3/O-T12,
 * plan/phases/trust-before-reach.md).
 *
 * Two halves meet here. The POLICY half is wiring's: `outbound_policy` lives on
 * the personality, and this looks it up through `lookupPersonality` on every
 * call rather than reading it once — a personality edited on disk is re-read by
 * the registry's mtime cache, so turning approval on applies to the next tool
 * call instead of the next restart (O-D8). The DELIVERY half belongs to the app
 * layer: which bot sends (O-T4) and where the queue lives are things only a
 * surface holding adapters knows, so they arrive as `outbox`.
 *
 * The returned object satisfies both `OutboxGate` (`@ethosagent/tools-messaging`)
 * and `WatcherOutboxGate` (`@ethosagent/tools-watchers`) structurally — neither
 * extension imports the other, or this. Its policy half is
 * {@link createOutboundPolicyGate}.
 */
export function createOutboxGate(deps: {
  lookupPersonality: (id: string) => PersonalityConfig | null | undefined;
  outbox: OutboxWiring;
}): OutboxGate {
  return {
    ...createOutboundPolicyGate({
      lookupPersonality: deps.lookupPersonality,
      ownerTarget: (platform) => deps.outbox.ownerTarget(platform),
    }),
    propose: (proposal) => deps.outbox.propose(proposal),
  };
}

/**
 * The policy half of the approval-outbox gate, with no queue behind it: does
 * this personality's `outbound_policy.approve_before_send` gate this platform,
 * and which chat is the operator's own. The one reading of `outbound_policy`
 * for a publication — {@link createOutboxGate} is built on it.
 *
 * Satisfies `WatcherDeliveryGate` (`@ethosagent/watchers`) structurally. The
 * app roots that construct a `WatcherManager` (`ethos gateway start`,
 * `ethos boot`, `ethos serve`) build one from their own personality registry
 * and pass it as `WatcherManagerConfig.deliveryGate`, so the delivery-time hold
 * exists before the first tick. The policy is looked up on every call.
 *
 * `reload` becomes the gate's `refresh`, which `WatcherManager.dispatchChange`
 * awaits before every delivery decision. A watcher fires off the cron tick, not
 * a turn, so nothing else reloads the registry first — and `ethos serve` reloads
 * it only through the web API. Pass `registry.loadFromDirectory(dir)`: it is
 * mtime-cached, so an unchanged directory costs a few `mtime` reads. Pinned by
 * `packages/wiring/src/__tests__/watcher-policy-refresh.test.ts`.
 */
export function createOutboundPolicyGate(deps: {
  lookupPersonality: (id: string) => PersonalityConfig | null | undefined;
  ownerTarget: OutboxGate['ownerTarget'];
  reload?: () => Promise<void>;
}): Pick<OutboxGate, 'gates' | 'ownerTarget'> & { refresh?: () => Promise<void> } {
  return {
    ...(deps.reload ? { refresh: deps.reload } : {}),
    gates(personalityId, platform) {
      const policy = deps.lookupPersonality(personalityId)?.outbound_policy;
      if (!policy?.approve_before_send) return false;
      // `channels` absent means every platform. An EMPTY list is read the same
      // way: a policy that switched approval on has asked for approval, and the
      // reading that gates more is the one a mis-parsed list can survive.
      const channels = policy.channels;
      return channels === undefined || channels.length === 0 || channels.includes(platform);
    },
    ownerTarget: (platform) => deps.ownerTarget(platform),
  };
}

/**
 * Gap 11 — live tool-reach getter for skills gating (`requires.tools` +
 * capability-mode filtering). Lazy on purpose: the closure re-reads the
 * registry on every `resolveSkills()` call, so MCP and plugin tools
 * registered after skills composition are visible. The personality's reach
 * (toolset ∪ attached MCP servers ∪ plugins) is intersected with
 * `getAvailable()` so registered-but-unavailable tools (failed
 * `isAvailable()`, e.g. missing env) don't satisfy `requires.tools`.
 */
export function createToolReachGetter(
  registry: DefaultToolRegistry,
): (personality: PersonalityConfig) => Set<string> {
  return (personality) => {
    const available = new Set(registry.getAvailable().map((t) => t.name));
    const reach = registry.toolNamesForPersonality(personality);
    return new Set([...reach].filter((name) => available.has(name)));
  };
}

// ---------------------------------------------------------------------------
// Main export types
// ---------------------------------------------------------------------------

/** Mutable ref for the gateway send function. Allows post-construction injection. */
export interface GatewaySendRef {
  fn: MessagingSendFn;
}

/** Late-binding ref for the loop-bearing GoalRunner, assigned in build-agent-loop. */
export interface GoalRunnerRef {
  runner?: GoalRunner;
}

export interface ComposeToolsResult {
  /** Mutable ref for injecting the real gateway send function post-construction. */
  gatewaySendRef: GatewaySendRef;
  /** Shared SQLite goal store — always present (one goals.db per dataDir). */
  goalStore: SQLiteGoalStore;
  /** Late-binding ref for the loop-bearing GoalRunner, assigned in build-agent-loop. */
  goalRunnerRef: GoalRunnerRef;
  /** Per-personality initiative on/off (cached); `buildPersonalityToolExclude` reads it each turn. */
  initiativeEnablement: InitiativeEnablement;
  /** The lazy initiative ledger the chat tools use; the manual runner borrows it (closed by the compose disposer). */
  initiativeLedger: LazyInitiativeStore;
  /** Skill pool built from composeSkills (needed by loadPlugins). */
  skillPool: Map<string, Skill>;
  /** Context injectors array (passed through to loadPlugins and AgentLoop). */
  injectors: ContextInjector[];
  /** Universal scanner (needed by loadPlugins for plugin skill merging). */
  skillScanner: UniversalScanner;
  /** The live SkillsInjector — surfaced so read-only surfaces (the web-api's
   *  `personalities.renderers`) reuse THIS instance's resolveSkills + mtime
   *  cache instead of constructing a second injector with a duplicate scanner. */
  skillsInjector: SkillsInjector;
  /** McpManager instance — threaded to the web-api so re-auth hits the live manager. */
  mcpManager: McpManager;
  /** Ground-truth turn auditors (T4). Empty when `grounding.enabled: false`. */
  turnAuditors: TurnAuditor[];
  /**
   * `ExecutionRouting.resolveDockerBackend` of this loop's routing — how the
   * Pi and ACP job runners (build-agent-loop.ts) reach the docker backend, so
   * they get the configured image instead of registering their own config.
   */
  resolveDockerBackend: () => Promise<ExecutionBackend>;
  /** Ground-truth consult for `MemoryCaptureRunner` (R8). Absent when
   *  `grounding.enabled: false`, so capture behaves exactly as before. */
  memoryConsult?: GroundingMemoryConsult;
  /** `routeFact` for `MemoryCaptureRunner`; present only when `world.enabled` and `world.extraction: 'propose'`. */
  worldCapture?: RouteFactFn;
  /** The ONE world runtime's owner-surface services (plan world-model 7.2); present only when `world.enabled`. */
  worlds?: Pick<WorldRuntime, 'service' | 'schema' | 'configService'>;
  /** `desktop.context.*` when the desktop is enabled; becomes `AgentLoopConfig.options.runImageWindow`. */
  runImageWindow?: { keep: number; ceiling: number };
  /** The desktop manager's view registry for web-api (plan 08 D18); present only when `desktop.enabled`. */
  desktopViews?: import('@ethosagent/tools-desktop').DesktopViewRegistry;
  /** `ExecutionRouting.resolvePosture` — surfaced as `CreateAgentLoopResult.executionPostureFor`. */
  executionPostureFor: ExecutionRouting['resolvePosture'];
  /** `routing.exec` and the tools built on it; `.route` is what goal acceptance checks run on (S1). */
  execRouted: ExecRouted;
  /** The probes + resolution `diagnose` runs on; surfaced as `CreateAgentLoopResult.runtimeDiagnosisDeps`. */
  runtimeDiagnosisDeps: DiagnoseRuntimeDeps;
}

/**
 * Resolve the ssh execution backend for a personality whose posture routes
 * remotely (plan T5). `undefined` means "nothing is routed remotely" — the
 * caller then leaves execution where it already was: the host `ScopedProcess`
 * at a `local`/`none` posture, or a refusal at an `ssh` posture that reaches
 * `hostExecForbidden` with no backend.
 *
 * Three conditions, all load-bearing:
 *   - the posture is `ssh` — i.e. the personality declared `execution: remote`;
 *   - a target is actually configured — `execution.ssh.host` IS the switch.
 *     With no target the resolver has already marked the posture refused
 *     (`sshRefused.reason === 'unconfigured'`), and returning `undefined` here
 *     is what makes that refusal real: no backend, so exec tools answer
 *     `not_available` instead of running the work on this machine;
 *   - the constitution permits un-sandboxed execution (D7). ssh is remote-host
 *     TRUST, not mount-confinement, so `requireSandbox` / `forbidLocal` refuses
 *     it: no backend is built, and exec tools answer `not_available` rather
 *     than quietly running on this machine.
 *
 * `constitutionForbidsLocal` is CALLED, with the constitution. It is a
 * function: naming it without calling it yields a truthy object, `!fn` is a
 * constant `false`, and the whole gate becomes dead code that both `tsc` and
 * Biome accept — an ssh personality would then execute locally while its
 * character sheet named a remote host.
 *
 * No `SessionManager` wrap (D5): each ssh exec opens its own connection, so
 * there is no persistent session to keep alive and nothing for the wrapper's
 * lane bookkeeping to describe.
 */
export async function resolveSshExecutionBackend(input: {
  posture: ExecutionPosture;
  ssh?: NonNullable<ExecutionBackendConfig['ssh']>;
  constitution?: Constitution;
  substitutionVars: { ethosHome: string; cwd: string };
  registry: ExecutionBackendRegistry;
  secrets: SecretsResolver;
  logger: Logger;
}): Promise<ExecutionBackend | undefined> {
  const { posture, ssh, constitution } = input;
  if (posture.backend !== 'ssh') return undefined;
  if (ssh?.host === undefined) return undefined;
  if (constitutionForbidsLocal(constitution)) return undefined;

  try {
    return await input.registry.resolve('ssh', {
      config: {
        substitutionVars: input.substitutionVars,
        ...(constitution ? { constitution } : {}),
        ssh,
      },
      secrets: input.secrets,
      logger: input.logger,
    });
  } catch (err) {
    // Fail loud, exactly as docker does — and name the target, because the one
    // thing an operator needs from a boot failure here is WHICH machine could
    // not be reached and what ssh said about it.
    const detail = err instanceof Error ? err.message : String(err);
    throw new Error(
      `execution backend "ssh" (${formatSshTarget(ssh)}, required by this personality's posture) could not be resolved: ${detail}`,
      { cause: err },
    );
  }
}

// `resolveExecRefusal` lives in ./exec-refusal (re-exported above).

/**
 * Per-turn execution routing — the resolution every execution-bearing tool
 * reads, and the injector that tells the model where its shell is.
 *
 * PER TURN, not per composition. One loop serves many personalities: a team
 * routes every member's turn through the loop built for the coordinator, the
 * CLI `/personality` command swaps the id on a loop already composed, and
 * web-api sends any non-team personality's turn to the loop built for
 * `config.personality`. A posture frozen at composition therefore ran one
 * personality's commands under another's — a member declaring `execution:
 * remote` on the coordinator's LOCAL backend, and, booted the other way round,
 * every other personality's commands on the remote host as the ssh login user.
 * Both while `ethos personality show <id>` and the web Execution tab, which
 * compute the posture per requested personality, printed the truthful one.
 *
 * Same shape and same reason as `createPersonalityFsReachResolver` and
 * `createPersonalityNetworkPolicyResolver`: hold the LIVE registry, take the
 * personality id per call, never capture one `PersonalityConfig`. That is also
 * what makes an `execution:` edited on disk take effect on the next turn.
 *
 * The route carries the personality itself, not just its id, because the docker
 * backend derives the container's mounts and network mode from
 * `ExecOpts.personality` — so `fs_reach` and `safety.network` follow the turn as
 * well, instead of personality B's container being built from A's reach.
 *
 * Backends are SELECTED per turn, never BUILT per turn: there are only two
 * kinds in this process, and their construction inputs are operator config,
 * identical for every personality. Only the CHOICE between them is
 * personality-shaped.
 */
export interface ExecutionRoutingInput {
  /** The LIVE registry — looked up per call, never snapshotted. */
  personalities: Pick<PersonalityRegistry, 'get'>;
  /** The deployment default: what this process booted as. */
  activePerson: PersonalityConfig;
  constitution?: Constitution;
  registry: ExecutionBackendRegistry;
  secrets: SecretsResolver;
  logger: Logger;
  substitutionVars: { ethosHome: string; cwd: string };
  /** Docker execution disabled in this process (desktop in-process backend). */
  disableDocker: boolean;
  /**
   * `execution.allowLocalFallback` — with `disableDocker`, run exec
   * personalities on the host instead of refusing them (S6 / D3).
   */
  allowLocalFallback?: boolean;
  /** `execution.docker.*` — container resource caps and the digest-pinned sandbox image. */
  docker?: { cpu?: number; diskMb?: number; image?: string; memoryMb?: number };
  /** `execution.ssh.*` — the one remote target this deployment knows. */
  ssh?: NonNullable<ExecutionBackendConfig['ssh']>;
  /** Cloud sandboxes (plan 08, `composeSandbox`); absent → no personality routes to one. */
  sandbox?: import('./compose-sandbox').SandboxRuntime;
  /**
   * Containerized-detection signals. Defaults to probing `process.env` plus the
   * real `/.dockerenv` and `/proc/1/cgroup`, which is what every deployment
   * uses. Injectable for the same reason `buildExecutionPosture` already makes
   * it injectable: a test of the DOCKER posture cannot be at the mercy of
   * whether the machine running it happens to be a container.
   */
  containerized?: ContainerizedDetectionInput;
  /**
   * `execution.containerized: true` from `~/.ethos/config.yaml` — merged into
   * the detection input as `detectContainerized`'s explicit config signal, so
   * the operator can declare a container auto-detection cannot see.
   */
  containerizedConfig?: boolean;
}

/** What a turn's personality resolved to: its posture, and the backend (if any) that will run it. */
export interface TurnExecution {
  person: PersonalityConfig;
  posture: ExecutionPosture;
  backend?: ExecutionBackend;
  /** A backend that could not be built for THIS personality, in its own words. */
  buildError?: string;
}

export interface ExecutionRouting {
  /** The deployment default's posture — what the character sheet and `check: run` read. */
  posture: ExecutionPosture;
  /** The deployment default's backend, resolved eagerly so a broken one fails at BOOT. */
  backend?: ExecutionBackend;
  /** Route for `terminal` / `run_code` / `run_tests` / `lint`. */
  exec: ExecutionRouter;
  /** Route for `process_*` — identical, except that an ssh posture refuses (D4). */
  process: ExecutionRouter;
  /** The full resolution, for the injector that tells the model where its shell is. */
  resolveTurn(personalityId: string | undefined): Promise<TurnExecution | undefined>;
  /**
   * The docker backend INSTANCE from the registry (no `SessionManager` wrap),
   * resolved with this deployment's one docker config: `execution.docker.*`
   * (image, cpu, disk), the constitution and the substitution vars. The single
   * owner of that config — every other docker consumer (the Pi and ACP job
   * runners in build-agent-loop.ts) resolves through here, never through the
   * registry directly. The registry memoises by NAME and keeps whichever ctx
   * resolved first, so a second call site with its own ctx decides the config
   * for every exec tool when it happens to run first: a Pi runner resolving
   * docker without `images` left every docker-posture `terminal` call refusing
   * with `MissingDockerImageError` under `ethos serve`. Pinned by
   * packages/wiring/src/__tests__/execution-docker-image.test.ts.
   */
  resolveDockerBackend(): Promise<ExecutionBackend>;
  /**
   * The posture alone — the same `postureFor` `resolveTurn` uses, without
   * building a backend. `undefined` for an id the registry does not know. Read
   * by the approval surfaces' danger predicate (`LOCAL_POSTURE_CONSEQUENTIAL_TOOLS`,
   * packages/wiring/src/danger-predicate.ts) so the approval decision and the
   * tool's execution agree on where a shell runs.
   */
  resolvePosture(personalityId: string | undefined): ExecutionPosture | undefined;
  /**
   * Release every execution backend instance — the ONE owner of them (F06 /
   * G6). That is the wrappers this routing built (a docker `SessionManager`,
   * whose per-session containers only it tracks) AND whatever else the
   * registry holds, including an instance the Settings probe resolved later.
   * Each instance is disposed exactly once, and a second call disposes
   * nothing: `buildInfrastructure` deliberately does not walk the registry.
   * Pinned by packages/wiring/src/__tests__/execution-dispose-ownership.test.ts.
   */
  dispose(): Promise<void>;
}

const UNKNOWN_PERSONALITY_REFUSAL =
  'execution refused: the personality for this turn is not in the registry, so no execution posture could be resolved for it';

/**
 * D4 — `process_*` is NOT routed over ssh in v1: a background process needs a
 * remote lifecycle (kill on stop, log capture, env delivery) that this backend
 * has no design for. It must not fall through to the host either — that would
 * put a detached process on the wrong machine while every other exec tool is
 * remote. So under an ssh posture these tools get NO backend and an explicit
 * refusal, whatever the constitution says.
 */
const processSshUnsupported = 'process tools are not routed over ssh in v1';
/** D17 (plan 07) — same reason, for a cloud sandbox. */
const processSandboxUnsupported = 'process tools are not routed to a cloud sandbox in v1';

export async function createExecutionRouting(
  input: ExecutionRoutingInput,
): Promise<ExecutionRouting> {
  const { personalities, activePerson, constitution, logger: log } = input;

  // The posture resolver accounts for backend AVAILABILITY: `dockerBuildable`
  // is false when Docker is disabled in this process. When the computed posture
  // is `docker` but no backend can be built, the resolver returns either an
  // honest `local` posture (un-sandboxed, runs on host) when the constitution
  // permits, or a `docker` hard-fail when it forbids `local`. Then:
  //   - posture `docker` + backend built → mount-confined in the container;
  //   - posture `local`/`none`           → host ScopedProcess (honest);
  //   - posture `docker` + NO backend    → host execution FORBIDDEN: exec tools
  //     become `not_available` rather than silently running on the host.
  await input.sandbox?.primeConfigured();
  const postureFor = (person: PersonalityConfig, ignoreSandbox = false): ExecutionPosture =>
    resolveExecutionPosture({
      personality: person,
      ...(input.sandbox && !ignoreSandbox ? { sandbox: input.sandbox.postureInput() } : {}),
      ...(constitution ? { constitution } : {}),
      containerized: {
        ...(input.containerized ?? { env: process.env }),
        ...(input.containerizedConfig === true ? { containerizedConfig: true } : {}),
      },
      dockerBuildable: !input.disableDocker,
      ...(input.allowLocalFallback === true ? { allowLocalFallback: true } : {}),
      // `execution.ssh.host`'s presence is the switch for the whole remote
      // posture. This is the call that decides what ACTUALLY executes, so it
      // must answer truthfully: claiming "not configured" here resolves an ssh
      // personality to `local` and runs its `terminal` / `run_code` /
      // `run_tests` / `lint` on this machine while the character sheet names a
      // remote target.
      sshConfigured: input.ssh?.host !== undefined,
      ...(input.ssh ? { sshTarget: formatSshTarget(input.ssh) } : {}),
      // The backend refuses every exec without an image; the posture says so (`withSandboxRoutingHint`).
      ...(input.docker?.image ? {} : { dockerImageMissing: true }),
    });

  // The registry already memoises by backend name; this map additionally
  // memoises the `SessionManager` wrapper, which the registry does not see, so
  // a second personality at the docker posture joins the existing session
  // bookkeeping instead of starting a parallel set of lanes.
  const backendCache = new Map<string, ExecutionBackend>();
  /** Set by the first `dispose()` — see the `ExecutionRouting.dispose` doc. */
  let disposal: Promise<void> | undefined;

  // See `ExecutionRouting.resolveDockerBackend` — the one place the docker
  // backend's config is assembled.
  function resolveDockerBackend(): Promise<ExecutionBackend> {
    const backendConfig: ExecutionBackendConfig = {
      substitutionVars: input.substitutionVars,
      // Absent leaves the backend on its `--cpus 2` default with no disk quota.
      ...(input.docker?.cpu !== undefined ? { cpu: input.docker.cpu } : {}),
      ...(input.docker?.diskMb !== undefined ? { diskMb: input.docker.diskMb } : {}),
      ...(input.docker?.memoryMb !== undefined ? { memoryMb: input.docker.memoryMb } : {}),
      // `execution.docker.image` is the runtime every docker exec runs in. Absent → the backend
      // refuses each exec with `MissingDockerImageError` (extensions/execution-docker).
      ...(input.docker?.image ? { images: { default: input.docker.image } } : {}),
      // F2 — pass the resolved constitution so the docker backend enforces
      // allowedMountRoots / deniedPathPrefixes against the ACTUAL mount set
      // (including the ownDir/skills/cwd defaults), not just declared fs_reach.
      ...(constitution ? { constitution } : {}),
    };
    return input.registry.resolve('docker', {
      config: backendConfig,
      secrets: input.secrets,
      logger: log,
    });
  }

  async function buildBackendFor(
    p: ExecutionPosture,
    person: PersonalityConfig,
  ): Promise<ExecutionBackend | undefined> {
    if (p.backend === 'sandbox') {
      const normal = () => buildBackendFor(postureFor(person, true), person);
      return sandboxRouteBackend(input.sandbox, p, normal, backendCache);
    }
    if (p.backend === 'docker') {
      if (input.disableDocker || p.dockerAbsent) return undefined;
      const cached = backendCache.get('docker');
      if (cached) return cached;
      let resolved: ExecutionBackend;
      try {
        resolved = await resolveDockerBackend();
      } catch (err) {
        // Lane B: fail loud. No silent docker -> local fallback. The A1
        // docker-absent guided-install/consent flow is Lane E.
        const detail = err instanceof Error ? err.message : String(err);
        throw new Error(
          `execution backend "docker" (required by this personality's posture) could not be resolved: ${detail}`,
          { cause: err },
        );
      }
      const wrapped = new SessionManager(resolved, {
        onEvent: (e) => {
          log.info(`execution session ${e.type}`, {
            personalityId: e.personalityId,
            sessionId: e.sessionId,
            reason: e.reason,
          });
        },
      });
      backendCache.set('docker', wrapped);
      return wrapped;
    }
    // Remote routing (plan T5). Returns undefined unless the posture, the
    // operator config and the constitution ALL say route — which is the common
    // case here, since this arm also runs for `local` and `none` postures.
    const cachedSsh = backendCache.get('ssh');
    if (cachedSsh && p.backend === 'ssh') return cachedSsh;
    const built = await resolveSshExecutionBackend({
      posture: p,
      ...(input.ssh ? { ssh: input.ssh } : {}),
      ...(constitution ? { constitution } : {}),
      substitutionVars: input.substitutionVars,
      registry: input.registry,
      secrets: input.secrets,
      logger: log,
    });
    if (built) backendCache.set('ssh', built);
    return built;
  }

  // The deployment default is resolved HERE, eagerly: it is what `run_code.isAvailable()` and the
  // `check: run` probe read, and resolving it at boot keeps an unreachable target or an
  // unbuildable daemon a loud startup failure rather than a mid-turn surprise.
  const posture = postureFor(activePerson);
  const backend = await buildBackendFor(posture, activePerson);
  // A sandbox posture is re-resolved per turn: plugin providers register after this boot pass.
  const activePosture = () => (posture.backend === 'sandbox' ? postureFor(activePerson) : posture);

  async function resolveTurn(
    personalityId: string | undefined,
  ): Promise<TurnExecution | undefined> {
    // No turn personality (a directly driven tool) → the deployment default this process built.
    const person = personalityId === undefined ? activePerson : personalities.get(personalityId);
    if (!person) return undefined;
    if (person.id === activePerson.id && posture.backend !== 'sandbox') {
      return { person, posture, ...(backend !== undefined ? { backend } : {}) };
    }
    const turnPosture = postureFor(person);
    try {
      const turnBackend = await buildBackendFor(turnPosture, person);
      return {
        person,
        posture: turnPosture,
        ...(turnBackend !== undefined ? { backend: turnBackend } : {}),
      };
    } catch (err) {
      // The deployment default's backend failure is a startup crash (above). A
      // NON-default personality's cannot be: the process is already serving
      // turns, and throwing here would take down an unrelated personality's
      // conversation. It refuses instead, and never falls back to the host —
      // the one outcome an `execution:` requirement rules out.
      const detail = err instanceof Error ? err.message : String(err);
      log.warn('execution posture: backend could not be built for this turn; execution refused', {
        personalityId: person.id,
        backend: turnPosture.backend,
        error: detail,
      });
      return { person, posture: turnPosture, buildError: detail };
    }
  }

  function routerFor(kind: 'exec' | 'process'): ExecutionRouter {
    return async (personalityId) => {
      const turn = await resolveTurn(personalityId);
      // An id the registry does not know REFUSES execution, never falling back
      // to the active personality's (possibly wider, possibly remote) route —
      // the same direction the `fs_reach` resolver degrades in.
      if (!turn) {
        return { hostExecForbidden: true, hostExecForbiddenMessage: UNKNOWN_PERSONALITY_REFUSAL };
      }
      if (kind === 'process' && turn.posture.backend === 'ssh') {
        return {
          personality: turn.person,
          hostExecForbidden: true,
          hostExecForbiddenMessage: processSshUnsupported,
        };
      }
      if (kind === 'process' && turn.posture.backend === 'sandbox') {
        return {
          personality: turn.person,
          hostExecForbidden: true,
          hostExecForbiddenMessage: processSandboxUnsupported,
        };
      }
      const turnRefusal = resolveExecRefusal(turn.posture, turn.backend !== undefined);
      const message = turn.buildError ?? turnRefusal.message;
      // A configured sandbox this personality is not routed to is named in the refusal.
      const route = {
        ...(turn.backend !== undefined ? { backend: turn.backend } : {}),
        personality: turn.person,
        hostExecForbidden: turnRefusal.forbidden,
        ...(message !== undefined ? { hostExecForbiddenMessage: message } : {}),
      };
      return withSandboxRoutingHint(route, turn.posture);
    };
  }

  return {
    posture,
    ...(backend !== undefined ? { backend } : {}),
    exec: routerFor('exec'),
    process: routerFor('process'),
    resolveTurn,
    resolveDockerBackend,
    resolvePosture: (personalityId) => {
      if (personalityId === undefined) return activePosture();
      const person = personalities.get(personalityId);
      if (!person) return undefined;
      return person.id === activePerson.id ? activePosture() : postureFor(person);
    },
    dispose: () => {
      // Memoised: a host that calls it twice disposes nothing twice.
      disposal ??= (async () => {
        const disposed = new Set<ExecutionBackend>();
        const disposeOnce = async (backend: ExecutionBackend): Promise<void> => {
          if (disposed.has(backend)) return;
          disposed.add(backend);
          await backend.dispose();
        };
        for (const [name, wrapped] of backendCache) {
          // A `SessionManager` disposes the registry instance it wraps
          // (`packages/core/src/execution/session-manager.ts`), so that instance
          // must not be disposed again by the registry pass below.
          const inner = input.registry.get(name);
          if (inner) disposed.add(inner);
          await disposeOnce(wrapped);
        }
        backendCache.clear();
        for (const name of input.registry.list()) {
          const backend = input.registry.get(name);
          if (backend) await disposeOnce(backend);
        }
      })();
      return disposal;
    },
  };
}

/**
 * The app layer's half of the approval outbox — the two things wiring cannot
 * answer for itself.
 *
 * `ownerTarget` is `channel_filter.<platform>.ownerUserId`, which lives on the
 * surface's channel config and not on `WiringConfig`. `propose` queues the
 * publication and resolves its sending bot (O-T4) from the config's bot
 * roster and bindings.
 *
 * Every root that can reach a channel supplies it, from
 * `apps/ethos/src/lib/outbox-wiring.ts`: `ethos gateway start` and
 * `ethos boot` from `createOutboxRuntime`, and `ethos serve` — no adapters,
 * but watcher tools whose stored `deliver` a gateway sends — from
 * `createOutboxProposalSide`. It arrives through `ComposeToolsDeps` (built at
 * the `composeAllTools` call in `packages/wiring/src/index.ts`). The roots that
 * leave it absent cannot publish: no `setMessagingSend`, so `send_message`
 * returns the default `gatewaySendRef` error below, and no watcher tools. Both
 * halves are pinned by `apps/ethos/src/__tests__/outbox-gate-live.test.ts`.
 */
export interface OutboxWiring {
  ownerTarget: OutboxGate['ownerTarget'];
  propose: OutboxGate['propose'];
}

export interface ComposeToolsDeps {
  infra: InfrastructureResult;
  profile: WiringProfile;
  /** Where each resource this stage opens registers its release (F06). */
  disposers: DisposerStack;
  /**
   * Approval outbox. Supplied by `ethos gateway start`, `ethos boot` and
   * `ethos serve`; absent on `chat`, `cron`, `mcp`, `batch`, `eval`, `acp` and
   * `bench`, none of which can reach a channel (see {@link OutboxWiring}).
   * Where absent, `send_message` and `watcher_create` behave exactly as they
   * did before Part 2 — pinned by `src/__tests__/outbox-gate.test.ts`.
   */
  outbox?: OutboxWiring;
  /** The build's usage meter (`./usage-meter.ts`) — the verifier and decomposer are metered (§5.4). */
  usageMeter: UsageMeter;
}

// ---------------------------------------------------------------------------
// Phase 7 — lazy main-provider resolver for the completion verifier. Mirrors
// buildCompressionSummarizer (index.ts): resolve the factory from the registry
// on first use, construct once, cache. Deferral matters because the verifier
// only needs a provider when a ticket with acceptance criteria completes.
// ---------------------------------------------------------------------------

function buildVerifierProviderGetter(
  registry: LLMProviderRegistry,
  config: WiringConfig,
  log: Logger,
  usageMeter: Pick<UsageMeter, 'meter'>,
  // The completion verifier by default; the world first build meters its calls as `tool_llm`.
  meterAs: { kind: UsageSourceKind; sourceRef?: string } = { kind: 'completion_verifier' },
): () => Promise<LLMProvider> {
  let cachedProvider: LLMProvider | undefined;
  return async () => {
    if (cachedProvider) return cachedProvider;
    const factory = registry.get(config.provider);
    if (!factory) {
      throw new Error(
        `LLM provider "${config.provider}" is not registered (completion verifier). ` +
          `Available: ${registry.list().join(', ')}`,
      );
    }
    const NOOP: SecretsResolver = {
      get: async () => null,
      set: async () => {},
      delete: async () => {},
      list: async () => [],
    };
    const provider = await factory({
      config: {
        provider: config.provider,
        model: config.model,
        apiKey: config.apiKey,
        ...(config.baseUrl ? { baseUrl: config.baseUrl } : {}),
        ...(config.apiVersion ? { apiVersion: config.apiVersion } : {}),
      },
      secrets: config.secretsResolver ?? NOOP,
      logger: log,
    });
    // §5.4 — attributed to the completing turn by the scope around its tool batch.
    cachedProvider = usageMeter.meter(
      provider,
      meterAs.kind,
      meterAs.sourceRef ? { sourceRef: meterAs.sourceRef } : undefined,
    );
    return cachedProvider;
  };
}

// ---------------------------------------------------------------------------
// Lane A Phase 2 (kanban-hooks-notify-parity) — auxiliary model for
// kanban_decompose. Resolved eagerly (composeAllTools is already async and
// runs once per AgentLoop construction) rather than lazily like the verifier
// getter above — there's no "only sometimes needed" argument once a team has
// kanban wired. Mirrors auxiliaryVision/auxiliaryWeb in build-agent-loop.ts:
// `provider`/`apiKey`/`baseUrl` default to the primary provider's values when
// unset, and an unregistered provider WARNS and degrades to `undefined`
// rather than throwing — kanban_decompose still registers as a tool, but
// returns a clear tool error at call time instead of crashing wiring for
// personalities that never call it. Exported for the wiring-level test.
// ---------------------------------------------------------------------------

export async function buildKanbanDecomposerProvider(
  registry: LLMProviderRegistry,
  config: WiringConfig,
  log: Logger,
  usageMeter: Pick<UsageMeter, 'meter'>,
): Promise<LLMProvider | undefined> {
  const aux = config.auxiliaryKanbanDecomposer;
  if (!aux) return undefined;
  const providerName = aux.provider ?? config.provider;
  const factory = registry.get(providerName);
  if (!factory) {
    log.warn(
      `auxiliary.kanban_decomposer provider "${providerName}" is not registered; ` +
        'kanban_decompose will return a tool error until it is',
    );
    return undefined;
  }
  const NOOP: SecretsResolver = {
    get: async () => null,
    set: async () => {},
    delete: async () => {},
    list: async () => [],
  };
  const baseUrl = aux.baseUrl ?? config.baseUrl;
  const provider = await factory({
    config: {
      provider: providerName,
      model: aux.model,
      apiKey: aux.apiKey ?? config.apiKey,
      ...(baseUrl ? { baseUrl } : {}),
      ...(config.apiVersion ? { apiVersion: config.apiVersion } : {}),
    },
    secrets: config.secretsResolver ?? NOOP,
    logger: log,
  });
  // §5.4 — a `kanban_decompose` call is in-turn utility spend.
  return usageMeter.meter(provider, 'tool_llm', { sourceRef: 'kanban_decompose' });
}

/**
 * Register all tool groups into the tool registry and wire supporting hooks.
 * Covers: file, terminal, web, todo, think, interactive, kanban, process,
 * image, code, browser, messaging, cron, TTS, skills compose + introspection,
 * MCP, design storage + model catalog + personality design, guard hooks, and
 * team memory (when teamName is set).
 */
export async function composeAllTools(
  wiringCtx: WiringContext,
  config: WiringConfig,
  opts: CreateAgentLoopOptions,
  deps: ComposeToolsDeps,
): Promise<ComposeToolsResult> {
  const { dataDir, log } = wiringCtx;
  const { infra, profile, disposers } = deps;
  const { personalities, activePerson, hooks, capabilityBackends, tools, clarifyBridge } = infra;

  // Materialize the personality's derived write directories BEFORE the posture
  // branch below, so every posture gets them: docker would otherwise let the
  // daemon auto-create the missing bind source as root (EACCES for the
  // `--user <uid>:<gid>` container), and local `Storage.write()` requires the
  // parent directory to already exist.
  await ensureFsReachDirs(
    activePerson,
    wiringCtx.storage,
    { ethosHome: dataDir, cwd: wiringCtx.workingDir },
    log,
  );

  const NOOP_SECRETS: SecretsResolver = {
    get: async () => null,
    set: async () => {},
    delete: async () => {},
    list: async () => [],
  };

  // -------------------------------------------------------------------------
  // Execution posture + backend, resolved PER TURN. See `createExecutionRouting`.
  // -------------------------------------------------------------------------
  const routing = await createExecutionRouting({
    personalities,
    activePerson,
    ...(infra.constitution ? { constitution: infra.constitution } : {}),
    registry: infra.executionBackends,
    sandbox: infra.sandboxRuntime,
    secrets: config.secretsResolver ?? NOOP_SECRETS,
    logger: log,
    substitutionVars: { ethosHome: dataDir, cwd: wiringCtx.workingDir },
    disableDocker: opts.disableDocker === true,
    ...(config.execution?.allowLocalFallback === true ? { allowLocalFallback: true } : {}),
    ...(config.execution?.containerized === true ? { containerizedConfig: true } : {}),
    ...(config.execution?.docker ? { docker: config.execution.docker } : {}),
    ...(config.execution?.ssh ? { ssh: config.execution.ssh } : {}),
  });
  disposers.push('execution routing', () => routing.dispose());
  const posture = routing.posture;
  const executionBackend = routing.backend;
  const execRouted = createExecRouted(routing.exec);
  const processRoute = routing.process;

  // Whether host execution is forbidden for the DEPLOYMENT DEFAULT. Read by the
  // `check: run` probe and the boot log; every tool reads the per-turn router
  // instead. See `resolveExecRefusal` for the three postures that refuse.
  const execRefusal = resolveExecRefusal(posture, executionBackend !== undefined);
  const hostExecForbidden = execRefusal.forbidden;
  if (hostExecForbidden) {
    // The posture's OWN wording when it has one (`resolveExecRefusal` supplies
    // it for the `none` posture and for both ssh refusals). The generic
    // sentence asserts that a sandbox/remote backend was REQUIRED and missing,
    // which is false for a `none` posture — the personality declares no
    // execution tools, so nothing was required — and blaming an absent daemon
    // sends an operator to install Docker for a deployment that never asked
    // for one.
    log.warn(
      execRefusal.message ??
        'execution posture: sandbox/remote backend required but none available; host exec forbidden',
      {
        personalityId: activePerson.id,
        backend: posture.backend,
        disableDocker: opts.disableDocker === true,
      },
    );
  }

  // `run_code.isAvailable()` reads `backendWired` below, which is a PROCESS-level
  // fact: the `Tool` contract's gate is sync and has no turn context, so it
  // reports the backend resolved at BOOT for the DEPLOYMENT DEFAULT personality
  // — for every personality this process serves, whatever posture their own turn
  // resolves. Two consequences follow that nothing else says out loud, and an
  // operator meets both as a bare "tool X is not callable":
  //   - `run_code` is filtered out of `toDefinitions()` on every turn, so no
  //     personality is ever offered it;
  //   - `scriptCallableFor` (packages/core/src/script-safe.ts) gates the WHOLE
  //     script-tool surface on `run_code` being in `getAvailable()`, so
  //     `ToolContext.scriptTools` is empty for every tool that reads it — the
  //     personality's own toolset never enters into it.
  // Logged only when some OTHER personality declares an execution tool: without
  // that the state is unremarkable (a chat-only deployment wires no backend by
  // design) and a warning on every normal boot is one operators learn to skip.
  if (executionBackend === undefined) {
    const execBearing = personalities
      .list()
      .filter((p) => p.id !== activePerson.id && hasExecTool(p))
      .map((p) => p.id);
    if (execBearing.length > 0) {
      log.warn(
        'execution: no backend was built for the default personality, so run_code reports ' +
          'not-available process-wide and the script-tool surface (ToolContext.scriptTools) is ' +
          'empty for every personality — including these, whose own posture would resolve one',
        {
          defaultPersonalityId: activePerson.id,
          defaultPosture: posture.backend,
          execBearingPersonalities: execBearing,
          disableDocker: opts.disableDocker === true,
        },
      );
    }
  }

  // -------------------------------------------------------------------------
  // Group A: inline tool factories
  // -------------------------------------------------------------------------

  for (const tool of createFileTools()) tools.register(tool);
  tools.register(
    createXSearchTool({
      // The tool reads its model override (`XAI_X_SEARCH_MODEL`) from here,
      // never from `process.env` itself.
      env: process.env,
      // Personality tools.yaml is the source of truth; config.toolSettings is
      // the global fallback layer — the same two layers web_search resolves.
      resolvePersonalitySetting: (personalityId) =>
        personalities.getToolsConfig(personalityId)?.x_search,
      ...(config.toolSettings ? { toolSettings: config.toolSettings } : {}),
    }),
  );
  tools.register(
    createEngineAskTool({
      // Each engine's `modelEnvVar` override is read from here, not by the tool.
      env: process.env,
      resolvePersonalitySetting: (personalityId) =>
        personalities.getToolsConfig(personalityId)?.engine_ask,
      ...(config.toolSettings ? { toolSettings: config.toolSettings } : {}),
    }),
  );
  const youtubeToolOptions = {
    resolvePersonalitySetting: (personalityId: string) =>
      personalities.getToolsConfig(personalityId)?.youtube,
    ...(config.toolSettings ? { toolSettings: config.toolSettings } : {}),
  };
  tools.register(createYouTubeSearchTool(youtubeToolOptions));
  tools.register(createYouTubeCommentsTool(youtubeToolOptions));
  // One service-account credential, two tools — same shape as the YouTube pair
  // above, and the reason both declare `settingsKey: 'search_console'`.
  const searchConsoleToolOptions = {
    resolvePersonalitySetting: (personalityId: string) =>
      personalities.getToolsConfig(personalityId)?.search_console,
    ...(config.toolSettings ? { toolSettings: config.toolSettings } : {}),
  };
  tools.register(createGscSitesTool(searchConsoleToolOptions));
  tools.register(createGscQueriesTool(searchConsoleToolOptions));
  // quora_search / linkedin_search / reddit_web_search read web_search's
  // EXISTING binding rather than a tools.yaml key of their own (plan D3a) —
  // same two layers web_search itself resolves, plus the same
  // construction-time backend preference and SearXNG rung createWebTools
  // receives in build-agent-loop.ts.
  const siteSearchToolOptions = {
    resolvePersonalitySetting: (personalityId: string) =>
      personalities.getToolsConfig(personalityId)?.web_search,
    ...(config.webSearchBackend ? { searchBackend: config.webSearchBackend } : {}),
    ...(config.searxngUrl ? { searxngUrl: config.searxngUrl } : {}),
    ...(config.toolSettings ? { toolSettings: config.toolSettings } : {}),
  };
  tools.register(createQuoraSearchTool(siteSearchToolOptions));
  tools.register(createLinkedInSearchTool(siteSearchToolOptions));
  // The credential-free rung under reddit_search below: same site-constrained
  // shape, no Reddit OAuth pair required.
  tools.register(createRedditWebSearchTool(siteSearchToolOptions));
  tools.register(createRedditSearchTool());
  tools.register(createRedditThreadTool());
  execRouted.register(tools, createTerminalTools({ route: execRouted.route }));
  if (config.nodes?.enabled === true) registerNodeTools(tools, processNodeHub(log)); // D18
  const assetDirFor = createAssetDirResolver((id) => personalities.get(id), {
    ethosHome: dataDir,
    cwd: wiringCtx.workingDir,
  });
  for (const tool of buildUiTools(assetDirFor)) tools.register(tool);
  const personalityDirFor = createPersonalityDirResolver((id) => personalities.get(id));
  for (const tool of buildCardTools({ personalityDir: personalityDirFor })) tools.register(tool);

  // One InMemoryTodoStore per process — lifetime tied to the AgentLoop.
  const { tools: todoTools } = composeTodo(wiringCtx);
  for (const tool of todoTools) tools.register(tool);
  tools.register(createThinkDeeperTool());

  for (const tool of composeInteractive(wiringCtx, { clarifyBridge }).tools) tools.register(tool);

  // Kanban tools — wired only when the active personality actually uses them.
  let kanbanStore: KanbanStore | null = null;
  if ((activePerson.toolset ?? []).some((name: string) => name.startsWith('kanban_'))) {
    const kanbanDbPath = resolveKanbanDbPath(config, dataDir);
    kanbanStore = new KanbanStore(kanbanDbPath, {
      ...(config.kanban?.maxInProgress !== undefined
        ? { maxInProgress: config.kanban.maxInProgress }
        : {}),
      ...(config.kanban?.maxInProgressPerProfile !== undefined
        ? { maxInProgressPerProfile: config.kanban.maxInProgressPerProfile }
        : {}),
    });
    const store = kanbanStore;
    disposers.push('kanban store', () => store.close());
    const kanbanOpts: {
      store: KanbanStore;
      hooks?: typeof hooks;
      autonomyTierOf?: AutonomyTierOf;
      personalityLookup?: (id: string) => { name: string } | undefined;
      decomposerProvider?: LLMProvider;
    } = {
      store,
      hooks,
      personalityLookup: (id: string) => {
        const p = personalities.get(id);
        return p ? { name: p.name } : undefined;
      },
      decomposerProvider: await buildKanbanDecomposerProvider(
        infra.llmProviders,
        config,
        log,
        deps.usageMeter,
      ),
    };
    if (config.trustPolicy?.mode === 'tiered') {
      const policy = config.trustPolicy;
      kanbanOpts.autonomyTierOf = (assignee) => {
        const stats = store.getMemberStats();
        const s = stats.get(assignee);
        if (!s) return undefined;
        const total = s.ticketsCompleted + s.ticketsFailed + s.ticketsOrphaned;
        const ratio = total > 0 ? s.ticketsCompleted / total : 0;
        return { tier: autonomyTier(s, policy), ratio };
      };
    }
    for (const tool of composeKanban(wiringCtx, kanbanOpts).tools) tools.register(tool);

    // Phase 7 — mandatory verifier review state on team (multi-personality) goals.
    // Praxis lesson: agents skip an optional review state, so on team deployments
    // the eval-harness verifier is default-wired, not opt-in.
    //
    // Ground-truth verification R8 — the verifier is now registered ALWAYS,
    // solo included. What changes with `teamName` is only whether the LLM
    // JUDGE runs: judging prose costs a model call and needs a team provider,
    // whereas a `check:` line states a fact a probe settles for free. A solo
    // deployment writing prose-only criteria therefore behaves exactly as it
    // did before — no provider, nothing to judge, completion proceeds.
    //
    // The probe roots relative check paths at the team's directory (R4), or at
    // the personality's own workdir when there is no team. Unresolvable →
    // omitted, and a ticket carrying checks then fails closed rather than
    // completing on a verification nobody ran.
    const verifyWorkdir =
      config.teamName !== undefined && isSafeTeamName(config.teamName)
        ? join(dataDir, 'teams', config.teamName)
        : assetDirFor(activePerson.id);
    // `check: run` executes THROUGH the personality's own execution posture —
    // the container when there is one, the host `ScopedProcess` at `local`, and
    // nothing at all when the personality may not run commands. Before this,
    // the probe spawned via `node:child_process` itself: a second execution
    // path with none of the controls attached to the first. `undefined` here
    // means `run` checks fail closed.
    const checkRunExec = createCheckRunExec({
      posture,
      ...(executionBackend !== undefined ? { backend: executionBackend } : {}),
      personality: activePerson,
      allowedCheckCommands: config.grounding?.kanban?.allowedCheckCommands ?? [],
      hostExecForbidden,
    });
    hooks.registerClaiming(
      'before_ticket_complete',
      createCompletionVerifier({
        ...(config.teamName !== undefined
          ? {
              getProvider: buildVerifierProviderGetter(
                infra.llmProviders,
                config,
                log,
                deps.usageMeter,
              ),
            }
          : {}),
        ...(verifyWorkdir !== undefined
          ? {
              probe: createCheckProbe({
                storage: wiringCtx.storage,
                workdir: verifyWorkdir,
                ...(checkRunExec !== undefined ? { exec: checkRunExec } : {}),
              }),
            }
          : {}),
        // Empty by default, so `check: run …` executes nothing until an
        // operator names a command.
        allowedCheckCommands: config.grounding?.kanban?.allowedCheckCommands ?? [],
        // `grounding.enabled` is the MASTER switch over both halves of this
        // feature; `grounding.kanban.checks` is the per-feature one. Either
        // being false turns the deterministic pass off WHOLE — nothing parsed,
        // nothing probed, nothing spawned — because an off-switch that leaves
        // half the feature running is worse than no switch at all: the
        // operator believes they turned it off.
        checks: kanbanChecksEnabled(config.grounding),
      }),
    );
  }

  // Goal store is shared infrastructure — a single goals.db per dataDir backs the
  // loop-bearing runner constructed later in build-agent-loop (it needs the
  // AgentLoop). It must exist for ANY personality so web-created goals execute,
  // independent of whether the personality exposes goal_* tools. Only the
  // agent-facing goal_* TOOLS stay gated by the personality's toolset.
  const goalStore = new SQLiteGoalStore(join(dataDir, 'goals.db'));
  // Lent to hosts as `CreateAgentLoopResult.goals`; its lifetime is this
  // loop's, so it is closed here, by the loop's dispose, and nowhere else.
  disposers.push('goal store', () => goalStore.close());
  const goalRunnerRef: GoalRunnerRef = {};
  if ((activePerson.toolset ?? []).some((name: string) => name.startsWith('goal_'))) {
    // goal_create refuses a shared turn's goal unless its origin derives
    // shared here — the same derivation the runner uses (build-agent-loop.ts).
    const goalPrivateChats = privateChatSetFrom(config.privateChats);
    for (const tool of createGoalTools(
      goalStore,
      (id) => goalRunnerRef.runner?.startGoal(id),
      (origin) => goalRoomAudience(origin, goalPrivateChats),
    ))
      tools.register(tool);
  }
  // `sandbox_inspect` (plan 08 Task 1.5.2): visible only to a personality whose toolset lists it
  // (`buildPersonalityToolExclude`); who may read which workspace is sandbox-inspect.ts.
  const inspectPrivateChats = privateChatSetFrom(config.privateChats);
  tools.register(
    createSandboxInspectTool(
      createSandboxInspectPort({
        runtime: infra.sandboxRuntime,
        goals: goalStore,
        originAudience: (origin) => goalRoomAudience(origin, inspectPrivateChats),
        secrets: config.secretsResolver ?? NOOP_SECRETS,
      }),
    ),
  );

  // Initiative engine, chat side (see `composeInitiativeChat`).
  const { initiativeLedger, initiativeEnablement, initiativeIndexInjector } =
    await composeInitiativeChat({
      storage: wiringCtx.storage,
      dataDir,
      log,
      personalities,
      tools,
      disposers,
      kanbanStore,
    });

  for (const tool of composeProcess(wiringCtx, {
    hookRegistry: hooks,
    // D4 — the process router excludes an ssh posture from remote routing and
    // refuses instead of running; it carries no backend on that branch.
    route: processRoute,
  }).tools)
    tools.register(tool);
  for (const tool of createImageTools({
    openaiApiKey: config.provider === 'openai' ? config.apiKey : undefined,
  }))
    tools.register(tool);

  // Vision tools are registered after plugin loading (they need `llm`).

  // Code tools (run_code/run_tests/lint) are registered unconditionally and route through the SAME
  // resolved posture as terminal/process (F1): docker → backend, local/none → host ScopedProcess,
  // docker-without-backend → refuse. run_code self-gates on `backend !== undefined` (`isAvailable()`).
  const codeTools = composeCode(wiringCtx, {
    route: execRouted.route,
    // `run_code.isAvailable()` is sync and has no turn context, so it answers
    // the process-level question — whether this deployment wired a code
    // execution backend at all — exactly as it did before. `execute()` gives
    // the per-turn truth.
    backendWired: executionBackend !== undefined,
  }).tools;
  execRouted.register(tools, codeTools);

  if (!opts.disableDocker) {
    for (const tool of composeBrowser(wiringCtx, {
      visionApiKey: config.apiKey,
      visionProvider: config.provider,
      visionModel: config.model,
      ...(config.browser?.navigationTimeoutMs !== undefined
        ? { navigationTimeoutMs: config.browser.navigationTimeoutMs }
        : {}),
      ...(config.browser?.commandTimeoutMs !== undefined
        ? { commandTimeoutMs: config.browser.commandTimeoutMs }
        : {}),
      ...(config.browser?.headed !== undefined ? { headed: config.browser.headed } : {}),
      ...(config.browser?.idleTimeoutMs !== undefined
        ? { idleTimeoutMs: config.browser.idleTimeoutMs }
        : {}),
      ...(config.browser?.profiles?.enabled !== undefined
        ? { profilesEnabled: config.browser.profiles.enabled }
        : {}),
      ...(config.browser?.proxy ? { proxy: config.browser.proxy } : {}),
      // B1 — the bridge makes `browser_request_takeover` registrable, so the bot-wall hint names it.
      clarifyBridge,
      writeRoots: (id?: string) => capabilityBackends.personalityFsReach?.(id).write ?? [],
      // D4-8 — `browser_fill_credential` audits every call here, and reports
      // itself unavailable when this is absent: no sink, no fill.
      ...(opts.observability
        ? {
            recordCredentialFill: (event: CredentialFillAuditEvent) =>
              opts.observability?.recordCredentialFill(event),
          }
        : {}),
    }).tools)
      tools.register(tool);
  }

  // Desktop computer use (plan 08 Task 3.4): nothing is built or registered unless
  // `desktop.enabled`. A personality still sees the tools only when its toolset.yaml lists them.
  const desktop = composeDesktop({
    desktop: config.desktop,
    dataDir,
    storage: wiringCtx.storage,
    hooks,
    personalities,
    activePersonalityId: activePerson.id,
    disposers,
    log,
    dockerAvailable: !opts.disableDocker && infra.sandbox.isAvailable(),
    // What makes `desktop_request_takeover` registrable, as it does for the browser takeover.
    clarifyBridge,
  });
  if (desktop) {
    for (const tool of desktop.tools) tools.register(tool);
    // Every approval surface builds its predicate over this loop's hook registry
    // (`createApprovalDangerPredicate`), which reads the classifier from here.
    registerRiskClassifiers(hooks, [desktop.riskClassifier]);
  }

  // Messaging tools — gatewaySendRef is a mutable object so the closure always
  // calls the latest injected function.
  const gatewaySendRef: GatewaySendRef = {
    fn: async () => ({
      ok: false,
      error: 'Gateway not active — send_message requires gateway mode',
    }),
  };

  const messagingAllowlist = await loadMessagingAllowlist(dataDir);

  // One gate object for both tools that can publish agent-drafted text to a
  // third party: `send_message` queues, `watcher_create` refuses.
  const outboxGate = deps.outbox
    ? createOutboxGate({
        lookupPersonality: (id) => personalities.get(id),
        outbox: deps.outbox,
      })
    : undefined;

  // One allowlist for both tools that can send to a channel: `send_message`
  // and `watcher_create`'s `deliver` (S5).
  const getAllowedTargets = (personalityId?: string): string[] => {
    if (!personalityId) return [];
    return messagingAllowlist.get(personalityId) ?? [];
  };

  for (const tool of composeMessaging(wiringCtx, {
    send: async (platform, target, body, botKey) =>
      gatewaySendRef.fn(platform, target, body, botKey),
    getAllowedTargets,
    outbox: outboxGate,
  }).tools)
    tools.register(tool);

  // N4 — default `after_ticket_revision` notifier, beside the completion
  // verifier that produces those bounces (registered in the kanban block
  // above). It lives HERE because it borrows the messaging seam just built
  // (`gatewaySendRef` resolves the live send at fire time; the stub outside
  // gateway mode refuses and the notice is dropped, fail-open). Gated on the
  // kanban block having run — nothing else fires the hook.
  if (kanbanStore !== null) {
    registerTicketRevisionNotifier({
      hooks,
      send: async (platform, target, body, botKey) =>
        gatewaySendRef.fn(platform, target, body, botKey),
      getAllowedTargets,
    });
  }

  // Cron tool — registered only when a CronScheduler was threaded through.
  // The gateway hosts' thread resolver (`gatewayTurnOrigin` →
  // `Gateway.originThreadIdFor`) rides along so a job created in a Slack
  // thread / Telegram topic records `origin.threadId` and delivers back there
  // (UBP-024; pinned by `__tests__/cron-origin-thread-wiring.test.ts`).
  if (opts.cronScheduler) {
    for (const tool of composeCron(wiringCtx, {
      scheduler: opts.cronScheduler,
      ...(opts.resolveOriginThreadId ? { resolveOriginThreadId: opts.resolveOriginThreadId } : {}),
    }).tools)
      tools.register(tool);
  }

  // Watcher tools — registered only when a WatcherManager was threaded through.
  if (opts.watcherManager) {
    for (const tool of composeWatchers(wiringCtx, {
      manager: opts.watcherManager,
      outbox: outboxGate,
      getAllowedTargets,
    }).tools)
      tools.register(tool);
  }

  // Voice tools — `voice_session` is the always-available capability marker that
  // makes a personality selectable for real-time voice (browser talk-mode /
  // telephony); the web talk-mode gate keys off its presence in the toolset.
  //
  // The outbound `call` tool goes live exactly when a trunk is configured:
  // `resolveSipTrunkClient` is the SAME derivation `buildVoiceStack` uses
  // (`voice.trunk.*` + `voice.livekit.*`), so "the tool is advertised" and "the
  // deployment can dial" are one fact rather than two that can disagree. With
  // neither block configured it returns undefined and `call.isAvailable()` stays
  // false with its existing error. `call` is in APPROVAL_SURFACE_ALWAYS_ASK
  // (see `./danger-predicate`), so the approval gate was in place before the
  // capability went live.
  //
  // The call log is threaded through so an agent-PLACED call leaves a row, the
  // way an inbound one always has. Optional: a surface that wires none (chat,
  // one-shot CLI) dials exactly as before and writes nothing.
  const sipTrunk = resolveSipTrunkClient(config);
  for (const tool of createVoiceTools({
    ...(sipTrunk ? { trunk: sipTrunk } : {}),
    ...(config.voice?.trunk?.fromNumber ? { fromNumber: config.voice.trunk.fromNumber } : {}),
    ...(opts.callLog ? { callLog: opts.callLog } : {}),
    onError: (message) => log.warn(`voice: ${message}`),
  }))
    tools.register(tool);

  // Meeting tool — `meet_join` self-reports unavailable until a MeetingClient is
  // wired (the Playwright/browser binding is app-layer/manual, not wired here).
  for (const tool of createMeetingTools()) tools.register(tool);

  // -------------------------------------------------------------------------
  // Phase B compose — skills (depends on personalities)
  // -------------------------------------------------------------------------

  const skillsCompose = await composeSkills(wiringCtx, {
    personalities,
    activePerson,
    hooks,
    platformPrompts,
    log,
    toolNamesForPersonality: createToolReachGetter(tools),
  });
  const { skillPool, injectors, scanner: skillScanner, skillsInjector } = skillsCompose;
  for (const tool of skillsCompose.tools) tools.register(tool);
  injectors.push(initiativeIndexInjector); // prompt-tail `append`

  const bootToolNames = new Set(activePerson.toolset ?? []);
  const attachedServers = new Set(activePerson.mcp_servers ?? []);
  const skillPassthrough = deriveSkillPassthrough(skillPool, activePerson, bootToolNames);

  // Skill introspection tools — skills_list + skill_view, plus the pending-queue
  // review tools. The queue is the learning inbox (L-T8): the same
  // `LearningInbox` the `learning.*` RPCs and `ethos learning` decide through,
  // so a chat-side reject writes the same `learning.reject` audit row. There is
  // no chat-side approve (L-D13).
  for (const tool of composeSkillsTools(wiringCtx, {
    skillPool,
    pendingSkills: learningPendingSkillsPort({
      storage: wiringCtx.storage,
      dataDir: wiringCtx.dataDir,
      personalities,
      defaultPersonalityId: activePerson.id,
      ...(opts.observability ? { observability: opts.observability } : {}),
    }),
  }).tools) {
    tools.register(tool);
  }

  // skill_propose — lets the agent propose new skills from chat when asked,
  // gated by the 'skills' toolset so personalities opt in via toolset.yaml.
  // Path 6 (plan `trust-before-reach.md` Part 4, L-T6): the proposal is a
  // learning candidate for the calling turn's personality, with the current
  // user turn frozen as its target case. It used to land in a flat
  // `skills/.pending/` that carried no personality at all.
  const learningCtx = { storage: wiringCtx.storage, dataDir: wiringCtx.dataDir, personalities };
  tools.register(
    createSkillProposeTool({
      learning: learningSubmitPort(learningCtx),
      dataDir: wiringCtx.dataDir,
      origin: 'chat',
      target: (ctx) => {
        const personality = personalities.get(ctx.personalityId ?? activePerson.id);
        return personality
          ? {
              personalityId: personality.id,
              scope: personality.skill_evolution?.scope,
              // Same key the fork passes: `false` refuses a `targetFile` rewrite.
              evolveExisting: personality.skill_evolution?.evolve_existing,
            }
          : null;
      },
      targetCaseIds: async (ctx, personalityId) => {
        // A shared turn's words are never frozen as a case (G1-8): the turn's
        // own audience, then the session's (`freezeLatestUserTurnCase`).
        const id = await freezeLatestUserTurnCase(learningCtx, infra.sessionCompose.sessionStore, {
          sessionId: ctx.sessionId,
          sessionKey: ctx.sessionKey,
          personalityId,
          ...(ctx.roomAudience ? { roomAudience: ctx.roomAudience } : {}),
          privateChats: privateChatSetFrom(config.privateChats),
        });
        return id ? [id] : [];
      },
      toolset: 'skills',
    }) as Tool,
  );

  // propose_self_amendment (plan personality-memory-boundary G2) — a personality
  // files a request to change its OWN toolset. Registered unconditionally, and
  // opt-in twice: the intake refuses a personality whose toolset.yaml does not
  // list the tool, and `personalityToolExclude` (build-agent-loop.ts) hides it
  // from every personality that does not, so their tool definitions and prompt
  // prefix are unchanged. The tool holds only the filing port; nothing here can
  // apply an amendment (G2-1).
  tools.register(
    createProposeSelfAmendmentTool(
      createAmendmentIntake({
        storage: wiringCtx.storage,
        dataDir: wiringCtx.dataDir,
        workingDir: wiringCtx.workingDir,
        personalities,
        tools,
        sessions: infra.sessionCompose.sessionStore,
        executionPostureFor: (personalityId) => routing.resolvePosture(personalityId),
        ...(opts.observability ? { observability: opts.observability } : {}),
        log,
      }),
    ),
  );

  // -------------------------------------------------------------------------
  // MCP tools
  // -------------------------------------------------------------------------

  const rawMcpConfig = await loadMcpConfig(wiringCtx.storage);
  const mcpConfig = applySkillPassthrough(
    rawMcpConfig,
    skillPassthrough,
    attachedServers,
  ) as Awaited<ReturnType<typeof loadMcpConfig>>;
  const mcpManager = new McpManager(mcpConfig, {
    logger: log,
    enableScopeProbe: process.env.ETHOS_MCP_SCOPE_PROBE === '1',
    // stdio clients need a resolver to materialise `${secrets:...}` env refs
    // at spawn time. OAuth transports still get the per-personality scoped
    // resolver derived from `innerSecrets`.
    secrets: config.secretsResolver,
    innerSecrets: config.secretsResolver,
    // Pinned by __tests__/mcp-discovery-wiring.test.ts.
    ...config.mcp,
    onToolsChanged: (added, removedNames) => {
      for (const t of added) tools.register(t);
      for (const name of removedNames) tools.unregister(name);
    },
  });
  // Pushed BEFORE the connects below, so a boot that fails mid-connect still
  // disconnects the stdio children it already spawned.
  disposers.push('mcp clients', () => mcpManager.shutdown());
  const mcpTools = await mcpManager.getToolsForPersonality(
    activePerson.id,
    activePerson.mcp_servers,
  );
  for (const tool of mcpTools) tools.register(tool);

  // Eagerly connect MCP servers for all other personalities so switching
  // personalities in a single `ethos serve` process has access to their tools.
  // (The boot personality's token is tried first above; others follow here.)
  for (const p of personalities.list()) {
    if (p.id === activePerson.id) continue;
    if (!p.mcp_servers?.length) continue;
    const pTools = await mcpManager.getToolsForPersonality(p.id, p.mcp_servers);
    for (const tool of pTools) tools.register(tool);
  }

  if (mcpConfig.length > 0) {
    const attached = activePerson.mcp_servers ?? [];
    if (attached.length === 0) {
      const names = mcpConfig.map((s) => s.name).join(', ');
      log.info(
        `MCP: 0 of ${mcpConfig.length} server(s) attached to "${activePerson.id}". ` +
          `Run 'ethos personality mcp ${activePerson.id} --attach <name>' to enable. ` +
          `Configured: ${names}`,
      );
    }
  }

  // -------------------------------------------------------------------------
  // Design storage + model catalog + personality design tools
  // -------------------------------------------------------------------------

  const designStorage: Storage = capabilityBackends.storage ?? new FsStorage();

  let resolvedModelCatalog = MODEL_CATALOG;
  if (config.modelCatalogConfig && config.modelCatalogConfig.enabled !== false) {
    try {
      const catalogUrl =
        config.modelCatalogConfig.url ?? 'https://ethos-agent.ai/api/model-catalog.json';
      const ttlMs = (config.modelCatalogConfig.ttlHours ?? 24) * 3_600_000;
      const cachePath = join(dataDir, 'cache', 'model-catalog.json');
      const manifest = await loadModelCatalog({
        url: catalogUrl,
        ttlMs,
        storage: designStorage,
        cachePath,
        logger: log,
      });
      if (config.modelCatalogConfig.providers) {
        for (const [providerId, providerCfg] of Object.entries(
          config.modelCatalogConfig.providers,
        )) {
          try {
            const providerManifest = await fetchManifest(providerCfg.url);
            if (providerManifest.providers[providerId]) {
              manifest.providers[providerId] = providerManifest.providers[providerId];
            }
          } catch {
            log.warn(
              `model catalog: per-provider override for '${providerId}' failed; using main catalog`,
            );
          }
        }
      }
      resolvedModelCatalog = manifestToEntries(manifest);
    } catch {
      log.warn('model catalog: remote load failed during wiring; using bundled snapshot');
    }
  }

  for (const tool of composePersonalityDesign(wiringCtx, {
    toolRegistry: tools,
    storage: designStorage,
    modelCatalog: resolvedModelCatalog,
    skills: [...skillPool.values()],
    personalityRegistry: personalities,
  }).tools) {
    tools.register(tool);
  }
  for (const tool of createTeamDesignTools({
    personalityRegistry: personalities,
    storage: designStorage,
    dataDir: wiringCtx.dataDir,
  })) {
    tools.register(tool);
  }

  // -------------------------------------------------------------------------
  // Guard hooks
  // -------------------------------------------------------------------------

  // CLI/TUI/ACP get the synchronous block-and-explain guard. An
  // approval-required command (command substitution) is refused here too,
  // unless the host later registers an approval gate on this loop and marks it
  // (`markHostApprovalGate` — the gateway's bot loops and systemLoop, and the
  // CLI/TUI/ACP loops via `wireTerminalApprovalGate` in
  // apps/ethos/src/terminal-approval.ts), in which case the gate asks a human
  // or refuses.
  if (profile !== 'web') {
    const guardOpts = { approvalGated: () => hasHostApprovalGate(hooks) };
    hooks.registerModifying(
      'before_tool_call',
      createTerminalGuardHook(TERMINAL_CHECKED_TOOLS, guardOpts),
    );
    hooks.registerModifying('before_tool_call', createProcessGuardHook(guardOpts));
  }

  // -------------------------------------------------------------------------
  // Ground-truth verification (T4) — evidence collector + per-turn ledger reset
  // + the claims auditor. Registered for solo AND team deployments, unlike the
  // kanban completion verifier above (R8). `isAlive` is the injected `pidAlive`
  // port; the layer crossing happens here, at the wiring seam, because the
  // groundtruth package may import nothing but `@ethosagent/types`.
  // -------------------------------------------------------------------------

  const grounding = composeGrounding({
    ...(config.grounding ? { config: config.grounding } : {}),
    hooks,
    pidAlive: isAlive,
  });
  injectors.push(...grounding.injectors);

  // Plan B — kanban role gate hook.
  if (kanbanStore !== null && config.teamName !== undefined && config.role !== undefined) {
    hooks.registerModifying(
      'before_tool_call',
      createKanbanRoleGateHook({
        role: config.role,
        personalityId: activePerson.id,
        store: kanbanStore,
        ...(config.coordinatorId !== undefined ? { coordinatorId: config.coordinatorId } : {}),
      }),
    );
  }

  // -------------------------------------------------------------------------
  // Team memory (when teamName is set)
  // -------------------------------------------------------------------------

  if (config.teamName) {
    if (!isSafeTeamName(config.teamName)) {
      throw new Error(
        `Invalid teamName "${config.teamName}": must match [a-zA-Z0-9_-]+ (no path separators or traversal)`,
      );
    }
    // The same composition web-api's TeamsService borrows via
    // `MemoryBundle.teamMemory` — one owner for team memory (F04 follow-up).
    const teamMemory = createTeamMemoryProvider({
      teamsDir: join(dataDir, 'teams'),
      teamName: config.teamName,
      storage: wiringCtx.storage,
    });
    initiativeLedger.readSources.teamMemory = teamMemory; // initiative runs read it too

    await seedTeamMemory(teamMemory, config.teamName);

    for (const tool of createTeamMemoryTools(teamMemory)) tools.register(tool);

    if (config.postmortems !== false) {
      const store = kanbanStore;
      registerPostmortemHandler({
        teamName: config.teamName,
        memory: teamMemory,
        hooks,
        // A shared task's postmortem never reaches team memory (B17).
        ...(store ? { isSharedTask: (id) => store.getTask(id)?.roomAudience === 'shared' } : {}),
      });
    }

    injectors.push(createTeamMemoryIndexInjector(teamMemory, config.teamName));

    // Lane C (kanban-hooks-notify-parity, Phase 2) — pending-notify queue.
    // One file per dataDir, same as goals.db: the ACP server (writer) opens
    // its own handle onto the same path independently, the same two-instance
    // pattern delivery-ledger.db already uses across the gateway and
    // web-api processes.
    const notifyQueue = new SQLiteNotifyQueue(join(dataDir, 'notify-queue.db'));
    disposers.push('notify queue', () => notifyQueue.close());
    injectors.push(createPendingNotifyInjector(notifyQueue, config.teamName));
  }

  // -------------------------------------------------------------------------
  // World model (plan world-model 4.6). Off by default: nothing below runs, no store is
  // opened, no tool is registered and no injector is pushed. This is the only place the world
  // runtime is created; its handles close with this stage's DisposerStack. Tools get a port, never
  // a provider, and only a personality listing them in toolset.yaml sees them (`worldTools`).
  // -------------------------------------------------------------------------
  let worldCapture: RouteFactFn | undefined;
  let worlds: ComposeToolsResult['worlds'];
  if (config.world?.enabled === true) {
    const worldRuntime = createWorldRuntime({
      dataDir,
      storage: wiringCtx.storage,
      config: config.world,
      providers: infra.worldProviders,
      secrets: config.secretsResolver ?? NOOP_SECRETS,
      logger: log,
      // The same function AgentSafety.injection.sanitize is built from (build-agent-loop.ts).
      sanitize: sanitizeInjection,
      build: worldBuildBindings(
        config,
        infra,
        wiringCtx,
        config.secretsResolver ?? NOOP_SECRETS,
        buildVerifierProviderGetter(infra.llmProviders, config, log, deps.usageMeter, {
          kind: 'tool_llm',
          sourceRef: 'world_build',
        }),
      ),
    });
    disposers.push('world runtime', () => worldRuntime.close());
    for (const tool of composeWorld(wiringCtx, { port: worldRuntime.toolPort() }).tools) {
      tools.register(tool);
    }
    injectors.push(worldRuntime.injector());
    initiativeLedger.readSources.worldPort = worldRuntime.toolPort();
    worlds = {
      service: worldRuntime.service,
      schema: worldRuntime.schema,
      configService: worldRuntime.configService,
    };
    // Extraction (plan world-model 6.2): the router over THIS runtime, never a second one. It is
    // handed out only when `world.extraction` is 'propose'; build-agent-loop.ts passes it to the
    // capture runner as `routeFact`. Pinned by __tests__/world-extraction-wiring.test.ts.
    if (resolveWorld({ world: config.world }).extraction === 'propose') {
      const router = new WorldCaptureRouter({
        service: worldRuntime.service,
        schema: worldRuntime.schema,
        onError: (e) => log.warn(`world: ${e instanceof Error ? e.message : String(e)}`),
      });
      worldCapture = (fact, job) => router.route(fact, job);
    }
  }

  // -------------------------------------------------------------------------
  // Remote execution injector (D4) — only when the TURN's personality actually
  // routes over ssh. A refused or fallen-back ssh posture must not tell the
  // model its commands run on another machine when they do not run at all, or
  // run here — and neither must a personality whose commands stay local, on a
  // deployment booted as one whose commands do not.
  //
  // It reads the same router the tools do, so what the model is told and what
  // actually executes come from ONE resolution. The `if` is only whether the
  // deployment can route at all: with no `execution.ssh.host` there is no
  // personality this could fire for, and the injector is not installed.
  // -------------------------------------------------------------------------

  if (config.execution?.ssh?.host !== undefined) {
    const sshCfg = config.execution.ssh;
    injectors.push(
      createRemoteExecutionInjector({
        resolveTarget: async (personalityId) => {
          const turn = await routing.resolveTurn(personalityId);
          // "Actually routes" is a resolved ssh BACKEND, never a posture that
          // merely asked for one: a refused `execution: remote` runs nowhere,
          // and telling the model its shell is on `build-01` would be a
          // sentence about a machine no command reaches.
          if (turn?.backend?.name !== 'ssh') return undefined;
          return {
            target: turn.posture.sshTarget ?? formatSshTarget(sshCfg),
            ...(sshCfg.remoteWorkdir !== undefined ? { remoteWorkdir: sshCfg.remoteWorkdir } : {}),
          };
        },
      }),
    );
  }

  // The cloud sandbox twin (plan 08 Wave 1): exec tools in the sandbox, file tools on host.
  if (infra.sandboxRuntime) injectors.push(sandboxNoteInjector(routing, infra.sandboxRuntime));

  // The docker twin (actionable-failures D10): where the exec tools run, and what is unreachable by
  // design. Reads the same `resolveTurn`; null for every non-docker posture.
  // Not installed when docker is disabled in this process: no per-prompt `resolveTurn` for a note that cannot fire.
  if (opts.disableDocker !== true) injectors.push(dockerNoteInjector(routing));
  // How to treat tool failures and `[ethos remedy]` blocks — every personality, fixed text.
  injectors.push(toolFailureGuidanceInjector());

  // -------------------------------------------------------------------------
  // Personality files injector
  // -------------------------------------------------------------------------

  // The prompt must name the SAME directory `files://` resolves to, so it goes
  // through the one resolver. An unresolvable asset folder (declared workdir
  // with an empty substitution variable) advertises nothing rather than a path
  // the render tools would refuse.
  const activeAssetDir = assetDirFor(activePerson.id);
  if (activeAssetDir) {
    injectors.push(createPersonalityFilesInjector(activePerson.id, activeAssetDir));
  }

  // -------------------------------------------------------------------------
  // UI-guidance injector — cards + Canvas composition rules
  // -------------------------------------------------------------------------

  // Gated on reach, not on registration: the card tools are always registered
  // (the registry filters them per personality), but turn-composition rules are
  // dead prompt weight for a personality that cannot emit a card. An undefined
  // toolset means "all tools", so it qualifies.
  const activeToolset = activePerson.toolset;
  const reachesCards =
    activeToolset === undefined ||
    activeToolset.some((name: string) => name === 'emit_card' || name === 'render_ui');
  if (reachesCards) {
    const personalityDir = personalityDirFor(activePerson.id);
    const templates = personalityDir
      ? await scanUiTemplates(wiringCtx.storage, personalityDir)
      : [];
    injectors.push(createUiGuidanceInjector({ personalityId: activePerson.id, templates }));
  }

  // -------------------------------------------------------------------------
  // Spoken-style injector — how a voice personality talks (voice V1a §4)
  // -------------------------------------------------------------------------

  // Gated on DECLARED intent to be heard: a `voice` block, or `voice_session`
  // in the toolset. Unlike the card injector above, an undefined toolset
  // ("all tools") does NOT qualify — most personalities are text-only, and
  // ~900 chars of rules about speaking is dead weight on every one of them.
  //
  // The content is built from the personality id ALONE and never consults the
  // turn, so the static prompt prefix stays byte-identical across turns — a
  // session that mixes typed and spoken turns is exactly the case that would
  // break if the per-turn fact lived here instead of on the message
  // (`packages/core/src/__tests__/prompt-prefix-stability.test.ts`).
  const speaks =
    activePerson.voice !== undefined ||
    (activeToolset?.some((name: string) => name === 'voice_session') ?? false);
  if (speaks) {
    injectors.push(createSpokenStyleInjector({ personalityId: activePerson.id }));
  }

  // -------------------------------------------------------------------------
  // Debug tools (debug sessions only)
  // -------------------------------------------------------------------------

  // `diagnose` (plan actionable-failures D9) is NOT debug-gated: the personality that needs it is the
  // one whose commands just failed, and it is `alwaysInclude`. Read-only; the checks are
  // `diagnoseRuntime` over the same `resolveTurn` the exec tools use. Pinned by
  // __tests__/diagnose-wiring.test.ts.
  // The same deps back `runtimePreflight` (serve startup) and `execution.health` (the web strip),
  // via `CreateAgentLoopResult.runtimeDiagnosisDeps`: one set of checks, no copy.
  const runtimeDiagnosisDeps: DiagnoseRuntimeDeps = {
    resolveTurn: (id) => routing.resolveTurn(id),
    dockerImage: config.execution?.docker?.image,
    probeDockerInfo,
    inspectImage: inspectDockerImage,
  };
  tools.register(
    buildDiagnoseTool({
      diagnose: (personalityId) => diagnoseRuntime(personalityId, runtimeDiagnosisDeps),
    }),
  );

  // `apply_remedy` (plan actionable-failures §4.8, D8) is OPT-IN: registered only when the host passes
  // `remedyApply` (`ethos serve`, desktop serve). The "a human approves every call" guarantee is the
  // pair (a) the danger predicate flags it in every mode (`ALWAYS_HUMAN_TOOLS`, danger-predicate.ts) and
  // (b) the web approval hook forces `hardline: true` and shows the command (approval-hook.ts), so no
  // lease, allowlist, smart reviewer or unattended opt-in decides it. It depends on the host gating
  // `before_tool_call`: core does not enforce `requiresApproval` (plan K11). A plugin cannot take the name
  // (`DefaultToolRegistry.register`). The command is rebuilt from `config.execution.docker.image`, never
  // from tool args. `alwaysInclude`, like `diagnose`; excluded from initiative and shared turns
  // (tool-classes.ts, audience.ts). Pinned by __tests__/apply-remedy-wiring.test.ts.
  if (opts.remedyApply === true) {
    tools.register(
      buildApplyRemedyTool({
        apply: async (id, io) => {
          const plan = planRemedyFix(id, {
            dockerImage: config.execution?.docker?.image,
            pullImage: (ref, pio) =>
              pullDockerImage(ref, { signal: pio.signal, onProgress: pio.onProgress }),
          });
          if (!plan.ok) return { ok: false, refused: true, output: plan.refusal };
          try {
            return { ok: true, output: await plan.plan.run(io) };
          } catch (err) {
            return { ok: false, output: err instanceof Error ? err.message : String(err) };
          }
        },
      }),
    );
  }

  if (wiringCtx.isDebugSession) {
    const debugTools = buildDebugTools({
      sessionStore: infra.sessionCompose.sessionStore,
      privateChats: privateChatSetFrom(config.privateChats),
    });
    for (const tool of debugTools) tools.register(tool);
  }

  return {
    gatewaySendRef,
    goalRunnerRef,
    goalStore,
    initiativeEnablement,
    initiativeLedger,
    skillPool,
    injectors,
    skillScanner,
    skillsInjector,
    mcpManager,
    turnAuditors: grounding.turnAuditors,
    resolveDockerBackend: routing.resolveDockerBackend,
    ...(grounding.memoryConsult ? { memoryConsult: grounding.memoryConsult } : {}),
    ...(worldCapture ? { worldCapture } : {}),
    ...(worlds ? { worlds } : {}),
    executionPostureFor: routing.resolvePosture,
    execRouted,
    runtimeDiagnosisDeps,
    ...(desktop
      ? { runImageWindow: desktop.runImageWindow, desktopViews: desktop.viewRegistry }
      : {}),
  };
}
