import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import type {
  AgentEvent,
  ModelDeviation,
  ModelResolutionFailure,
  ModelTierName,
  PersonalityConfig,
  PersonalityRegistry,
  ToolFilterOpts,
  TurnAudience,
} from '@ethosagent/types';
import {
  hasIncognitoAncestor,
  incognitoSessionMetadata,
  isIncognitoSession,
  isSharedSession,
  PERSONALITY_MEMORY_WITHHELD_METADATA_KEY,
  sessionAudienceStampFor,
} from '../../chat-audience';
import { deriveFsReachPaths, EmptySubstitutionError } from '../../fs-reach';
import { servesServerCompaction } from '../../providers/chained-provider';
import {
  admitsMissionContainedExec,
  ROOM_AUDIENCE_METADATA_KEY,
  resolveTurnAudience,
  sharedTurnDenyFor,
  withPersonalityMemoryWithheld,
  withSharedAudienceExclusions,
} from '../audience';
import { routeTurnModel } from '../model-route';
import { parseSmallWindowToolset } from '../small-window-toolset';
import { routeTurnTier } from '../tier-router';
import { resolveToolLoading } from '../tool-loading';
import type { LoopDeps, TurnSetup, TurnSetupResult } from '../turn-context';
import type { TurnDecisions } from '../turn-decisions';
import { describeResolutionFailure, resolveTurnModel } from '../turn-model';
import { turnGateWindow } from '../turn-window';
import { turnUsageCharges } from '../usage-charges';

/**
 * Where a declaration that did not resolve lives, and the edit that fixes it —
 * appended to the D6/D14 refusal so it names a file and a line, not a concept.
 * Only for the DECLARATION failures: the role-binding and no-default failures
 * already carry their own fix from `resolveModel` (none of them lists
 * "Configured models:").
 */
function declarationFix(
  personality: PersonalityConfig,
  failure: ModelResolutionFailure,
  deps: LoopDeps,
  runOverride: string | undefined,
): string {
  if (failure.fix !== undefined && !failure.fix.includes('Configured models:')) return '';
  if (runOverride?.trim())
    return ' It came from this run’s model pin: pin a configured model instead.';
  const id = personality.id;
  if (Object.hasOwn(deps.modelResolution.routing, id)) {
    return ` It comes from \`modelRouting.${id}\` in ~/.ethos/config.yaml: set it to a configured model or a role.`;
  }
  const file = personality.soulFile
    ? join(dirname(personality.soulFile), 'config.yaml')
    : `the "${id}" personality's config.yaml`;
  return (
    ` To fix it, either add \`modelRouting.${id}: default\` to ~/.ethos/config.yaml (it outranks ` +
    `the personality's own declaration), or change the \`model\` lines in ${file} to a configured ` +
    `model or a role.`
  );
}

/**
 * THE rule for which personality a turn runs as: the named one if it resolves,
 * otherwise the registry's default. Shared by `setupTurn` below, by
 * `AgentLoop.resolvePersonality` (which the realtime voice host borrows), and by
 * `AgentLoop.getPersonalityBudgetCap`, so no surface keeps a second copy.
 */
export function resolvePersonality(
  registry: PersonalityRegistry,
  personalityId: string | undefined,
): PersonalityConfig {
  return (personalityId ? registry.get(personalityId) : null) ?? registry.getDefault();
}

/**
 * Turn-setup stage: session resolve/create, personality, trace, budget-cap
 * check, turn counter, tier resolution, run_start event, tool filters,
 * session_start hook, credential gate.
 *
 * Yields AgentEvent while running; returns TurnSetupResult.
 */
export async function* setupTurn(
  deps: LoopDeps,
  text: string,
  opts: {
    sessionKey?: string;
    personalityId?: string;
    abortSignal?: AbortSignal;
    tierOverride?: ModelTierName;
    modelOverride?: string;
    modelOverrideSource?: 'room';
    toolsetOverride?: string[];
    toolsetNarrow?: string[];
    toolsetExclude?: string[];
    credentialPrompt?: boolean;
    roomAudience?: TurnAudience;
    skipPersonalityMemory?: boolean;
    judgeAudience?: boolean;
    incognito?: boolean;
    readmitReadTools?: boolean;
    readmitContainedExec?: 'mission-goal';
    skipMemoryPrefetch?: boolean;
  },
  /** This turn's decision-event queue (../turn-decisions); absent in stage-level tests. */
  decisions?: TurnDecisions,
): AsyncGenerator<AgentEvent, TurnSetupResult> {
  const sessionKey = opts.sessionKey ?? `${deps.platform}:default`;

  // Step 1: Resolve or create session
  const existingSession = await deps.session.getSessionByKey(sessionKey);
  const ethosSession =
    existingSession ??
    (await deps.session.createSession({
      key: sessionKey,
      platform: deps.platform,
      model: deps.llm.model,
      provider: deps.llm.name,
      personalityId: opts.personalityId,
      workingDir: deps.workingDir,
      usage: {
        inputTokens: 0,
        outputTokens: 0,
        cacheReadTokens: 0,
        cacheCreationTokens: 0,
        estimatedCostUsd: 0,
        apiCallCount: 0,
        compactionCount: 0,
      },
    }));

  const sessionId = ethosSession.id;

  // plan personality-memory-boundary G1 — the turn's audience: the caller's
  // `roomAudience` narrowed by the session's sticky stamp (`resolveTurnAudience`,
  // ../audience.ts). A caller that names NO audience (web `chat.send` with a
  // session id, a fork) gets the session's own: `isSharedSession`
  // (../../chat-audience.ts) — its stamp, else its key shape, so a pre-upgrade
  // unstamped group session still runs shared (verification round B15).
  // The session is then stamped (`sessionAudienceStampFor`): a shared turn
  // stamps `'shared'` so every later turn is shared too, whoever the caller is;
  // a private turn on an unstamped channel-shaped key records the judged
  // `'private'` only when the caller judged the room (`opts.judgeAudience`,
  // the gateway — verification round E5); a D8 turn records the withheld
  // marker. The write MERGES into
  // metadata (`updateSession` replaces it wholesale). Pinned by
  // `packages/core/src/__tests__/shared-audience.test.ts`.
  //
  // Incognito (plan incognito-sessions D5): the turn is incognito when the
  // caller asks or the session carries the stamp, but never when the caller's
  // own audience is shared — a group lane or non-owner DM runs plain shared
  // and gets no re-admission (fail closed). Incognito requests `'shared'`.
  // A session already stamped shared / withheld but not incognito is a group or
  // non-owner transcript: it is caller-shared whatever `opts` say.
  const meta = ethosSession.metadata;
  const stampedIncognito = isIncognitoSession(ethosSession);
  const callerShared =
    opts.roomAudience === 'shared' ||
    opts.skipPersonalityMemory === true ||
    (!stampedIncognito &&
      (meta?.[ROOM_AUDIENCE_METADATA_KEY] === 'shared' ||
        meta?.[PERSONALITY_MEMORY_WITHHELD_METADATA_KEY] === true));
  const incognito = !callerShared && (opts.incognito === true || stampedIncognito);
  // A delegated/background child (`<parent>:sub:…`, `:job:…`) of an incognito
  // session inherits the stamp (so readers refuse its transcript) but never
  // the shell: it is caller-shared, so `incognito` above stays false.
  const inheritsIncognito =
    !stampedIncognito && (await hasIncognitoAncestor(deps.session, sessionKey));
  const requestedAudience =
    incognito || inheritsIncognito
      ? ('shared' as const)
      : (opts.roomAudience ?? (isSharedSession(ethosSession) ? ('shared' as const) : undefined));
  const sessionAudience = resolveTurnAudience(requestedAudience, ethosSession.metadata);
  // D8 — a non-owner DM runs shared for this turn only, keeping the sender's
  // own `user:<id>` read (`withPersonalityMemoryWithheld`, ../audience.ts).
  // The narrowing never reaches a later turn: the stamp below is computed from
  // `sessionAudience`, and the withheld marker it adds is read only by
  // post-turn learners (`turnWasShared`), never by `resolveTurnAudience`.
  const { roomAudience, userMemoryOnly } = withPersonalityMemoryWithheld(
    sessionAudience,
    opts.skipPersonalityMemory,
  );
  const stamped = sessionAudienceStampFor(
    sessionAudience,
    userMemoryOnly,
    ethosSession,
    opts.judgeAudience === true,
    incognito,
  );
  const finalStamp = inheritsIncognito
    ? incognitoSessionMetadata(stamped ?? ethosSession.metadata)
    : stamped;
  if (finalStamp) await deps.session.updateSession(sessionId, { metadata: finalStamp });

  // A session's personality is bound at creation and never changes. The
  // effective personality therefore comes from the SESSION, not from the
  // caller's per-turn `opts` — otherwise turn 2 of an existing session could
  // run as a different personality while the session row still names the
  // original, silently mixing two personalities into one transcript (which
  // `personality evolve` then reads back as training evidence).
  let effectivePersonalityId: string | undefined;
  if (!existingSession) {
    // Fresh session — this turn's personality is what it gets bound to.
    effectivePersonalityId = opts.personalityId;
  } else if (existingSession.personalityId) {
    if (opts.personalityId && opts.personalityId !== existingSession.personalityId) {
      yield {
        type: 'error',
        error: `Session ${sessionKey} is bound to personality "${existingSession.personalityId}". A session's personality cannot be changed. Start a new session as "${opts.personalityId}", or fork this one.`,
        code: 'personality_locked',
      };
      yield { type: 'done', text: '', turnCount: 0 };
      return { kind: 'refused' };
    }
    effectivePersonalityId = existingSession.personalityId;
  } else if (opts.personalityId) {
    // Legacy row created before the binding rule — bind it on first use rather
    // than refusing, so pre-existing sessions become immutable from here on.
    await deps.session.updateSession(sessionId, { personalityId: opts.personalityId });
    effectivePersonalityId = opts.personalityId;
  }

  const personality = resolvePersonality(deps.personalities, effectivePersonalityId);

  // D10 — an incognito turn keeps observability metadata, not content: tool
  // args and LLM payloads are not stored (`storeToolArgs: 'none'`,
  // `storeLlmPayloads: 'metadata'`, the non-full values in
  // `PersonalityObservabilityConfig`). Pinned by `__tests__/incognito.test.ts`.
  const obsConfig = incognito
    ? {
        ...personality?.safety?.observability,
        storeToolArgs: 'none' as const,
        storeLlmPayloads: 'metadata' as const,
      }
    : personality?.safety?.observability;

  const traceId = deps.observability?.startTurnTrace({
    sessionId,
    personalityId: personality?.id,
    obsConfig,
    // Gap 1 (P2-counters) — `ethos_turn_outcomes_total{platform,...}` reads
    // this back off the trace at close; previously never recorded.
    attrs: { platform: deps.platform },
  });
  // plan decision-provider-personality §15.3 — arms only for a personality
  // that declares decision sites; otherwise no seam gets a sink.
  decisions?.arm(personality, traceId, sessionId);

  // Budget cap check — refuse before any LLM work when the session has already
  // exceeded the personality's per-session spending limit.
  const currentSpend = deps.sessionCosts.get(sessionKey) ?? 0;
  if (personality.budgetCapUsd != null && currentSpend >= personality.budgetCapUsd) {
    if (traceId) deps.observability?.endTrace(traceId, 'error');
    deps.observability?.flush();
    yield {
      type: 'error',
      error: `Budget cap of $${personality.budgetCapUsd.toFixed(2)} exceeded for this session ($${currentSpend.toFixed(4)} spent). Use /budget reset to start a new budget window.`,
      code: 'BUDGET_EXCEEDED',
    };
    yield { type: 'done', text: '', turnCount: 0, ...(traceId ? { traceId } : {}) };
    return { kind: 'refused' };
  }

  // The turn's filesystem reach — working directory AND read/write allowlist,
  // from ONE derivation. `fs_reach` is a personality declaration and the
  // personality resolves per turn, so the derivation lives here rather than on
  // the loop; `deps.workingDir` is the boot-time cwd an undeclared personality
  // keeps. The whole result is threaded on `TurnSetup` because the derivation
  // is not idempotent: re-deriving downstream with the resolved workdir as
  // `cwd` would compound a declared `${CWD}/...` workdir.
  //
  // `deriveFsReachPaths` throws `EmptySubstitutionError` when a DECLARED path
  // names a substitution variable that resolves to empty — a configuration
  // error, and previously an exception thrown mid-turn out of the tool stage.
  // Refuse the turn the way this stage already refuses a blown budget cap or a
  // missing credential: error event, done, `refused` — before
  // `recordTurnStart` burns a turn number.
  let workingDir: string;
  let fsReach: TurnSetup['fsReach'];
  try {
    const ethosHome = deps.dataDir ?? join(homedir(), '.ethos');
    const derived = deriveFsReachPaths(personality, {
      ethosHome,
      self: personality.id,
      cwd: deps.workingDir,
    });
    workingDir = derived.workdir;
    // plan personality-memory-boundary G1-5 / E4 — a shared turn's scoped
    // Storage reads nothing under the state dir but its own files/, ui/,
    // SOUL.md and the skills, and no private memory anywhere
    // (`sharedTurnDenyFor`, ../audience.ts); `resolveCapabilities` builds the
    // same deny for `scopedFs`. A private turn carries no predicate. Pinned by
    // the G1-5 and E4 cases in shared-audience.test.ts.
    const denyWhen = sharedTurnDenyFor(
      roomAudience,
      {
        stateDirs: [ethosHome],
        ...(deps.privateMemoryRoots ? { extraRoots: deps.privateMemoryRoots } : {}),
      },
      personality.id,
    );
    // Verification round E3 — a read reach of `/` (a gateway started with cwd
    // `/`, as a desktop-spawned one is) reaches every path on the machine,
    // including the macOS `/System/Volumes/Data` firmlink view of the state
    // dir. The deny layers fold that firmlink (`foldForDeny`), but a reach
    // this wide is almost never meant: say so once per personality per loop.
    if (derived.read.some((p) => resolve(p) === '/') && !deps.rootReachWarned.has(personality.id)) {
      deps.rootReachWarned.add(personality.id);
      deps.logger?.warn(
        `[fs_reach] personality "${personality.id}" can read the whole filesystem ("/" is in ` +
          `its read reach — the working directory is "${derived.workdir}"). Start Ethos from a ` +
          `project directory, or declare fs_reach.read in the personality's config.yaml.`,
      );
    }
    fsReach = {
      read: derived.read,
      write: derived.write,
      writeDeny: derived.writeDeny,
      ...(denyWhen ? { denyWhen } : {}),
    };
  } catch (err) {
    if (!(err instanceof EmptySubstitutionError)) throw err;
    if (traceId) deps.observability?.endTrace(traceId, 'error');
    deps.observability?.flush();
    yield {
      type: 'error',
      error: `Personality "${personality.id}" has an unusable fs_reach: ${err.message}`,
      code: 'FS_REACH_INVALID',
    };
    yield { type: 'done', text: '', turnCount: 0, ...(traceId ? { traceId } : {}) };
    return { kind: 'refused' };
  }

  // Q2 — advance the per-session turn counter. `turnNumber` drives the
  // anti-thrashing compaction cooldown; `lastCompactionTurn` is the turn the
  // previous compaction fired (0 = never).
  const { turnNumber, lastCompactionTurn } = await deps.session.recordTurnStart(sessionId);

  // Resolve the model this turn runs on — the six rungs of D7, through the ONE
  // resolver (`resolveModel`, reached via `resolveTurnModel`, which adds the
  // D11b shim for a deployment that has no registry yet).
  // A tier override (from /tier command via RunOptions) is the ROLE asked for,
  // and applies for this entire turn.
  const turnTierOverride = opts.tierOverride;
  if (turnTierOverride) {
    deps.observability?.recordTierOverride({
      traceId: traceId ?? '',
      actor: 'user',
      tier: turnTierOverride,
      personalityId: personality.id,
    });
  }

  // plan decision-provider-jev §8.3 (D15, R1) — with no user override, an
  // injected tier router may downgrade the turn to `trivial`, and only when
  // `trivial` and `default` resolve to different models this turn
  // (`routeTurnTier`, ../tier-router). No router configured → `undefined`, so
  // this line is exactly `turnTierOverride ?? 'default'`. Routing adds nothing
  // to the prompt: it changes the model, never the text sent.
  //
  // The router's decision rows are held until `run_start` has been yielded
  // (§15.3: the router row follows `run_start`), see ../turn-decisions.
  const routerSink = turnTierOverride ? undefined : decisions?.sinkFor();
  if (routerSink) decisions?.hold();
  const routedTier = turnTierOverride
    ? undefined
    : await routeTurnTier({
        router: deps.tierRouter,
        message: text,
        personality,
        ...(opts.abortSignal ? { signal: opts.abortSignal } : {}),
        ...(traceId ? { traceId } : {}),
        ...(routerSink ? { decisionSink: routerSink } : {}),
        resolve: (role) => {
          const resolved = resolveTurnModel({
            personality,
            role,
            ctx: deps.modelResolution,
            ...(opts.modelOverride ? { runOverride: opts.modelOverride } : {}),
            ...(opts.modelOverrideSource === 'room'
              ? { runOverrideLabel: "This room's policy" }
              : {}),
            llmName: deps.llm.name,
            llmModel: deps.llm.model,
          });
          if (resolved.ok === false) return null;
          // A model this loop cannot reach would refuse the turn: not a
          // downgrade target.
          if (!routeTurnModel(deps.llm, resolved, deps.modelResolution).ok) return null;
          return { provider: resolved.provider, model: resolved.model };
        },
      });
  if (routedTier) {
    deps.observability?.recordTierOverride({
      traceId: traceId ?? '',
      actor: 'framework',
      tier: routedTier,
      personalityId: personality.id,
    });
  }

  const activeTier = turnTierOverride ?? routedTier ?? 'default';
  // An explicit per-run model pin is rung 0 — it outranks the manifest, the
  // routing override, the personality's own declaration and the deployment
  // default. A caller naming a model for one turn knows something no static
  // declaration does, and `source: 'run-override'` now says so rather than
  // borrowing the `personality` label the frozen union used to force.
  const turnModel = resolveTurnModel({
    personality,
    role: activeTier,
    ctx: deps.modelResolution,
    ...(opts.modelOverride ? { runOverride: opts.modelOverride } : {}),
    ...(opts.modelOverrideSource === 'room' ? { runOverrideLabel: "This room's policy" } : {}),
    llmName: deps.llm.name,
    llmModel: deps.llm.model,
  });

  // D6/D14 — the declaration names a model this machine does not have, so
  // nothing runs. A refusal, never a silent reroute: substituting another model
  // changes the agent while keeping its name, and the substitution is
  // discovered on the invoice. The personality itself still LOADED — its
  // toolset, memory and skills are intact; only the turn is refused.
  if (turnModel.ok === false) {
    if (traceId) deps.observability?.endTrace(traceId, 'error');
    deps.observability?.flush();
    yield {
      type: 'error',
      error:
        describeResolutionFailure(personality.id, turnModel) +
        declarationFix(personality, turnModel, deps, opts.modelOverride),
      code: 'model_unresolved',
    };
    yield { type: 'done', text: '', turnCount: 0, ...(traceId ? { traceId } : {}) };
    return { kind: 'refused' };
  }

  const effectiveModel = turnModel.model;
  // What reaches `CompletionOptions.modelOverride` / `.providerEntry` (D21,
  // D23b): compared against the provider ENTRY the model names, never against
  // `deps.llm.model`, which on a chain moves with cooldown state
  // (`routeTurnModel`). Selecting a provider OUTSIDE the loop's LLM is
  // T1.20 (`LoopDeps.providerFor`); until then an entry the loop cannot reach
  // refuses rather than being sent to whichever provider it holds.
  const route = routeTurnModel(deps.llm, turnModel, deps.modelResolution);
  if (!route.ok) {
    if (traceId) deps.observability?.endTrace(traceId, 'error');
    deps.observability?.flush();
    yield { type: 'error', error: route.reason, code: 'model_unresolved' };
    yield { type: 'done', text: '', turnCount: 0, ...(traceId ? { traceId } : {}) };
    return { kind: 'refused' };
  }
  const { modelOverride, providerEntry, effort } = route;

  // D17 — the `once` suppression set, owned by the loop instance. A config fact
  // (an unbound role, a manifest outranking a declaration) is true until
  // someone edits a file, so repeating it every turn trains people to stop
  // reading it; a live condition (`once: false`) is announced every time.
  let deviation: ModelDeviation | undefined = turnModel.deviation;
  if (deviation?.once) {
    // NUL-joined: a separator no id, no kind and no declared value can
    // contain, so two different triples cannot collide into one suppression.
    const key = `${personality.id}\u0000${deviation.kind}\u0000${deviation.declared}`;
    if (deps.deviationSeen.has(key)) deviation = undefined;
    else deps.deviationSeen.set(key, true);
  }

  // Phase 5: emit run_start trace so consumers (TUI, CLI verbose, telemetry)
  // can surface the resolved provider/model and routing source.
  // B3 — the turn's `traceId` rides `run_start` so a surface that only sees the
  // event stream can name the turn (and join it to `observability.db`) before
  // any output arrives. Omitted when no observability adapter is wired.
  yield {
    type: 'run_start',
    provider: turnModel.provider,
    model: effectiveModel,
    source: turnModel.source,
    ...(deviation ? { deviation } : {}),
    ...(traceId ? { traceId } : {}),
  };
  decisions?.release();

  // Allowed tool names for this personality (undefined = no restriction)
  const baseToolset = opts.toolsetOverride ?? personality.toolset ?? undefined;
  const narrow = opts.toolsetNarrow;
  let allowedTools =
    narrow && baseToolset ? baseToolset.filter((t) => narrow.includes(t)) : (narrow ?? baseToolset);

  // Lane 3(b) / D20 — declared small-window toolset narrowing. When wiring
  // resolved small-window mode AND this turn's personality declares
  // `context_engine_options.small_window_toolset`, the effective toolset is
  // the declared set (intersected — a declaration can never escalate beyond
  // the allowlist computed above). `allowedTools` gates BOTH toDefinitions()
  // and executeParallel downstream, so a narrowed-out tool is rejected exactly
  // like a disallowed one. Static per loop + personality — never per turn —
  // so the tool payload in the request prefix stays byte-stable.
  //
  // Whether small-window mode is on for THIS personality: a wired resolver
  // answers per personality and workdir (memoized in wiring, so the answer is
  // constant while its inputs are); without one the loop-level flag applies.
  const smallWindowOverlay = deps.smallWindowResolver
    ? await deps.smallWindowResolver(personality, workingDir)
    : undefined;
  const smallWindow = smallWindowOverlay ? smallWindowOverlay.smallWindow : deps.smallWindow;
  if (smallWindow) {
    const declared = parseSmallWindowToolset(
      personality.context_engine_options?.small_window_toolset,
    );
    if (declared) {
      allowedTools = allowedTools ? allowedTools.filter((t) => declared.includes(t)) : declared;
    }
  }
  // Per-personality plugin + MCP gate (default-deny: missing field = no access)
  const allowedPlugins = personality.plugins ?? [];

  // Build per-tool MCP allowlist from mcp.yaml policy (if present).
  const mcpServers = deps.mcpPolicy?.servers;
  const allowedMcpTools: Record<string, string[]> | undefined = mcpServers
    ? Object.fromEntries(
        Object.entries(mcpServers)
          .filter(([, v]) => v.tools !== undefined || v.enabled === false)
          .map(([k, v]) => {
            if (v.enabled === false) return [k, []];
            const tools = v.tools;
            return [k, tools ?? []];
          }),
      )
    : undefined;

  // Surface exclusion is deliberately NOT folded into `allowedTools`: it must
  // outrank `alwaysInclude` and reach MCP/plugin tools too, which only the
  // filterOpts path does. Static per surface, so tool definitions stay
  // byte-identical across turns (see tool-definition-stability.test.ts).
  // The wiring's per-personality exclusion (plan decision-tool D13) is UNIONED
  // with it, never replaces it; it depends only on the personality, so the
  // same stability holds.
  //
  // A shared turn additionally unions `SHARED_AUDIENCE_EXCLUDED_TOOLS`
  // (`withSharedAudienceExclusions`, ../audience.ts) — the same outranking
  // path, so memory tools stay out even when `alwaysInclude`d or reached via
  // MCP/plugins. Sticky per session, so definitions stay stable within one.
  const personalityExclude = deps.personalityToolExclude?.(personality) ?? [];
  const excludeTools = withSharedAudienceExclusions(
    roomAudience,
    personalityExclude.length > 0
      ? [...new Set([...(opts.toolsetExclude ?? []), ...personalityExclude])]
      : opts.toolsetExclude,
    incognito, // D3 — the owner gets the process tools back; callerShared is never incognito
    incognito && opts.readmitReadTools === true, // opt-in read tools, incognito owner only
    // ADR 0015: a native mission goal attempt whose exec runs in the mission's box. The flag alone
    // admits nothing; `admitsMissionContainedExec` also checks audience, lineage and key.
    admitsMissionContainedExec({
      flag: opts.readmitContainedExec,
      roomAudience,
      incognitoLineage:
        incognito || opts.incognito === true || stampedIncognito || inheritsIncognito,
      skipMemoryPrefetch: opts.skipMemoryPrefetch,
      sessionKey,
    }),
  );
  const filterOpts: ToolFilterOpts = {
    allowedMcpServers: personality.mcp_servers ?? [],
    allowedPlugins,
    ...(allowedMcpTools && Object.keys(allowedMcpTools).length > 0 ? { allowedMcpTools } : {}),
    ...(excludeTools ? { excludeTools } : {}),
  };

  // reach-and-containment Part 1 (C2) — on-demand tool loading runs INSIDE the
  // allowlist computed above (D1-10: after small-window narrowing). Undefined
  // unless the wiring resolver engages it, and then everything downstream is
  // byte-identical to the no-loading path.
  const toolLoading = resolveToolLoading({
    resolver: deps.toolLoading,
    registry: deps.tools,
    personality,
    allowedTools,
    filterOpts,
    sessionMetadata: ethosSession.metadata,
  });

  // Step 2: Fire session_start hooks
  await deps.hooks.fireVoid(
    'session_start',
    {
      sessionId,
      sessionKey,
      platform: deps.platform,
      personalityId: personality.id,
    },
    allowedPlugins,
  );

  // v2.2: Pre-turn credential check — surface a credential_required event
  // before the LLM call so the host can prompt the user for auth. Runs only
  // when the caller says its surface consumes the event
  // (`RunOptions.credentialPrompt`): every other consumer of this loop —
  // delegation, background jobs, cron, goals, MCP export — would see a turn
  // refused with empty text and no explanation, which is worse than letting
  // the plugin's own call fail with its normal error. Pinned by
  // `packages/core/src/__tests__/credential-check-gate.test.ts`.
  if (deps.credentialCheck && opts.credentialPrompt === true) {
    const missing = await deps.credentialCheck(sessionKey, text, {
      personalityId: personality.id,
      allowedPlugins,
    });
    if (missing) {
      if (traceId) deps.observability?.endTrace(traceId, 'error');
      deps.observability?.flush();
      yield {
        type: 'credential_required',
        pluginId: missing.pluginId,
        credentialKey: missing.credentialKey,
        kind: missing.kind,
        label: missing.label,
        description: missing.description,
        authUrl: missing.authUrl,
        sessionKey,
        pendingUserMessage: text,
      };
      yield { type: 'done', text: '', turnCount: 0, ...(traceId ? { traceId } : {}) };
      return { kind: 'refused' };
    }
  }

  const memScopeId = `personality:${personality.id}`;
  const turnRef = { sessionId, sessionKey, traceId, personalityId: personality.id, incognito }; // §5.2 charges

  return {
    kind: 'ready',
    setup: {
      sessionId,
      sessionKey,
      personality,
      workingDir,
      fsReach,
      obsConfig,
      traceId,
      turnNumber,
      lastCompactionTurn,
      activeTier,
      effectiveModel,
      modelOverride,
      providerEntry,
      ...(effort !== undefined ? { effort } : {}),
      serverCompaction: { active: servesServerCompaction(deps.llm, providerEntry) },
      allowedTools,
      allowedPlugins,
      filterOpts,
      memScopeId,
      roomAudience,
      ...(incognito ? { incognito } : {}),
      ...(userMemoryOnly ? { userMemoryOnly } : {}),
      ...(toolLoading ? { toolLoading } : {}),
      ...(smallWindowOverlay ? { smallWindowOverlay } : {}),
      ...(() => {
        const w = turnGateWindow(deps.llm, deps.compaction?.contextWindowFor, modelOverride);
        return w !== undefined ? { gateWindowTokens: w } : {};
      })(),
      ...(ethosSession.metadata ? { sessionMetadata: ethosSession.metadata } : {}),
      charges: turnUsageCharges(deps, turnRef),
    },
  };
}

/**
 * ADR 0015 (G-MSN-EXEC). `RunOptions` extends it, so the field is declared beside the step that
 * reads it. A native mission goal attempt whose exec runs in the mission's box: re-admits
 * `MISSION_CONTAINED_EXEC_TOOLS` (never `process_*`), only when `admitsMissionContainedExec` also
 * holds (shared audience, no incognito lineage, `skipMemoryPrefetch`, a `goal:<id>:attempt-<n>`
 * key). Set only by `createGoalAttempt` (wiring), from `MissionActBinding.attempt`, the one
 * setter; pinned by `mission-exec-readmit.test.ts` and wiring's `mission-exec-census.test.ts`.
 */
export interface ExecReadmit {
  readmitContainedExec?: 'mission-goal';
}
