import type {
  AgentEvent,
  AgentSafety,
  Attachment,
  DryRunToolPlan,
  HookRegistry,
  LLMProvider,
  McpPolicy,
  Message,
  MessageContent,
  PersonalityConfig,
  PersonalityObservabilityConfig,
  ScriptToolsApi,
  SessionStore,
  SteerSink,
  Storage,
  ToolContext,
  ToolFilterOpts,
  ToolRegistry,
  ToolResult,
  VoiceTurnOrigin,
} from '@ethosagent/types';
import type { ContextStore } from '../../context-store';
import { redactArgs } from '../../dry-run';
import type { AgentLoopObservability } from '../../observability/agent-loop-observability';
import { SimpleCompletionImpl } from '../../simple-completion';
import { extractFilePath } from '../extract-file-path';
import { capIngestedResult } from '../ingestion-cap';
import { checkMcpEnabled, checkMcpRejectArgs } from '../mcp-policy';
import { recordMemoryWriteIfApplicable } from '../memory-telemetry';
import { handleUntrustedResult } from '../result-defense';
import { hookResult, resultImageContent } from '../result-images';
import { buildScopedStorage } from '../scoped-storage';
import { recordSkillInvoked } from '../skill-telemetry';
import { drainSteerEntries, persistSteer, type SteerVision, steerContentBlocks } from '../steer';
import { recordEscalation, type TierEscalationRef } from '../tier-escalation';
import { toolCostFields } from '../tool-cost';
import { toolsetNarrowingOf } from '../toolset-narrowing';
import type { WatcherTap } from '../turn-context';
import { approverSinkOf, type TurnDecisions } from '../turn-decisions';
import type { TurnUsageCharges } from '../usage-charges';
import {
  advanceDowngrade,
  consultWatcherHalt,
  type DowngradeState,
  enforceBeforeToolCall,
  isDowngraded,
  runToolsInTaintScope,
} from './per-call-enforcement';
import { redactToolResultSecrets } from './result-redaction';
import { persistReturnDirect } from './return-direct';
import type { ScriptToolBridge } from './script-tool-bridge';
import type { CompletedToolCall, UsageSink } from './stream-step';
import {
  emitToolRejection,
  rejectAbortedCall,
  rejectOverCapEscalation,
  validateRepairedArgs,
} from './tool-rejection';
import { answerToolSearch, recordDirectLoads } from './tool-search';
import type { TurnUsageAccumulator } from './turn-finalizer';

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export type ProcessToolsResult =
  | { kind: 'continue'; successCount: number; hookDenials: number }
  | { kind: 'return-direct'; text: string; turnCount: number };

export interface ToolProcessingDeps {
  tools: ToolRegistry;
  hooks: HookRegistry;
  session: SessionStore;
  safety: AgentSafety;
  observability?: AgentLoopObservability;
  mcpPolicy?: McpPolicy;
  onToolMetric?: (opts: {
    pluginId: string;
    toolName: string;
    ok: boolean;
    durationMs: number;
    sessionId: string;
    turnId: string;
  }) => void;
  sessionCosts: Map<string, number>;
  /** Successful `think_deeper` escalations per sessionKey — see `checkEscalationCap`. */
  sessionEscalations: Map<string, number>;
  turnUsage?: TurnUsageAccumulator; // for a tool-reported cost_usd — ../tool-cost
  storage?: Storage;
  dataDir?: string;
  platform: string;
  resultBudgetChars: number;
  teamId?: string;
  sessionReadMtimes: Map<string, Map<string, { mtimeMs: number; readAtTurn: number }>>;
  llm: LLMProvider; // the tools' `ctx.llm` — metered as `tool_llm` under `usage` (§5.2)
}

export interface ToolProcessingContext {
  completedToolCalls: CompletedToolCall[];
  sessionId: string;
  sessionKey: string;
  personality: PersonalityConfig;
  /** The turn's working directory — see `TurnSetup.workingDir`. Per-turn, not
   *  per-loop, because it comes from the turn's personality. */
  workingDir: string;
  /** The turn's `fs_reach` allowlist, from the same derivation as
   *  `workingDir` — see `TurnSetup.fsReach`. */
  fsReach: import('../turn-context').TurnSetup['fsReach'];
  traceId: string | undefined;
  obsConfig: PersonalityObservabilityConfig | undefined;
  effectiveModel: string;
  providerEntry: import('@ethosagent/types').CompletionOptions['providerEntry'];
  allowedTools: string[] | undefined;
  allowedPlugins: string[];
  filterOpts: ToolFilterOpts;
  toolLoading?: import('../tool-loading').ToolLoadingState; // Part 1 — see ./tool-search
  llmMessages: Message[];
  abortSignal: AbortSignal;
  turnCount: number;
  baseMessageCount: number;
  memScopeId: string;
  userScopeId: string | undefined;
  watcherTap: WatcherTap;
  usageSink: UsageSink;
  /** tools-as-code-api Lane B — per-turn bridge for in-script tool calls. */
  scriptToolBridge?: ScriptToolBridge;
  /** This run's get/setContext store — one per `AgentLoop.run()` (agent-loop.ts). */
  contextStore: ContextStore;
  decisions?: TurnDecisions; // decision-provider-personality §15.3 — ../turn-decisions
  charges: TurnUsageCharges; // §5.2 — `TurnSetup.charges`

  // Downgrade state — mutable refs
  dgEnabled: boolean;
  dgRemaining: DowngradeState;
  dgTools: Set<string>;
  dgTurns: number;

  // Dry-run state — mutable refs
  dryRun: boolean;
  dryRunState: { callCount: number; cap: number; capped: number; plan: DryRunToolPlan[] };

  // Tier escalation ref
  tierEscalationRef: TierEscalationRef;

  // Steer
  steerSink?: SteerSink;
  /** UBP-012 — which steer attachment blocks the turn's model can read. */
  steerVision?: SteerVision;

  /** Set when this turn's text is a transcript of speech — threaded onto every
   *  `before_tool_call` payload so the approval surface can tell a spoken
   *  request from a typed one. Absent on typed turns. */
  voiceOrigin?: VoiceTurnOrigin;

  // Run options
  opts: {
    agentId?: string;
    rootSessionKey?: string;
    jobId?: string;
    reviewOfJobId?: string;
    roomAudience?: import('@ethosagent/types').TurnAudience; // RESOLVED (`TurnSetup.roomAudience`)
    initiator?: import('@ethosagent/types').TurnInitiator;
    origin?: string;
    attachments?: Attachment[];
    dryRun?: boolean;
    userId?: string;
    a2aDelegation?: { traceId: string; depth: number; reserveOutbound: () => boolean };
  };
}

// ---------------------------------------------------------------------------
// processTools — one iteration's tool handling
// ---------------------------------------------------------------------------

export async function* processTools(
  deps: ToolProcessingDeps,
  ctx: ToolProcessingContext,
): AsyncGenerator<AgentEvent, ProcessToolsResult> {
  // Step 9: Pre-flight hooks → execute non-rejected tools → collect all results

  // Phase 30.2 — tools call ctx.emit() during execution. We drain events in
  // real-time via an async queue that runs concurrently with executeParallel.
  // The resolver is signalled on each push and on completion. Lane E widened
  // the queue from progress-only to AgentEvent so the ScriptToolBridge can
  // emit inner-call tool_start/tool_end (audience: 'internal') mid-execution
  // through the same drain.
  const progressQueue: AgentEvent[] = [];
  let progressQueueResolve: (() => void) | null = null;
  const pushLiveEvent = (event: AgentEvent): void => {
    progressQueue.push(event);
    progressQueueResolve?.();
    progressQueueResolve = null;
  };

  const scopedStorage = buildScopedStorage(deps.storage, deps.safety, ctx.fsReach);

  // FW-28 — retrieve or create the per-session mtime registry for this turn.
  let sessionMtimes = deps.sessionReadMtimes.get(ctx.sessionKey);
  if (!sessionMtimes) {
    sessionMtimes = new Map();
    deps.sessionReadMtimes.set(ctx.sessionKey, sessionMtimes);
  }

  const toolCtxBase = {
    sessionId: ctx.sessionId,
    sessionKey: ctx.sessionKey,
    platform: deps.platform,
    workingDir: ctx.workingDir,
    agentId: ctx.opts.agentId,
    rootSessionKey: ctx.opts.rootSessionKey ?? ctx.sessionKey,
    // No `?? sessionKey` fallback (unlike rootSessionKey) — jobId must stay
    // undefined for a foreground turn (D22).
    ...(ctx.opts.jobId !== undefined ? { jobId: ctx.opts.jobId } : {}),
    ...(ctx.opts.reviewOfJobId !== undefined ? { reviewOfJobId: ctx.opts.reviewOfJobId } : {}),
    ...(ctx.opts.roomAudience !== undefined ? { roomAudience: ctx.opts.roomAudience } : {}),
    ...(ctx.opts.initiator !== undefined ? { initiator: ctx.opts.initiator } : {}),
    ...toolsetNarrowingOf(ctx.allowedTools, ctx.filterOpts.excludeTools),
    origin: ctx.opts.origin,
    ...(ctx.opts.a2aDelegation ? { a2aDelegation: ctx.opts.a2aDelegation } : {}),
    personalityId: ctx.personality.id,
    memoryScopeId: ctx.memScopeId,
    ...(ctx.userScopeId ? { userScopeId: ctx.userScopeId } : {}),
    ...(deps.teamId !== undefined && { teamId: deps.teamId }),
    ...(ctx.opts.dryRun ? { dryRun: true as const } : {}),
    currentTurn: ctx.turnCount,
    messageCount: ctx.baseMessageCount + ctx.turnCount,
    abortSignal: ctx.abortSignal,
    emit: (event: {
      type: 'progress';
      toolName: string;
      message: string;
      percent?: number;
      audience?: 'internal' | 'user' | 'dashboard';
    }) => {
      pushLiveEvent({
        type: 'tool_progress',
        toolName: event.toolName,
        message: event.message,
        ...(event.percent !== undefined && { percent: event.percent }),
        audience: event.audience ?? 'internal',
      });
    },
    resultBudgetChars: deps.resultBudgetChars,
    readMtimes: sessionMtimes,
    ...(scopedStorage ? { storage: scopedStorage } : {}),
    ...(ctx.personality.safety?.network ? { networkPolicy: ctx.personality.safety.network } : {}),
    ...ctx.contextStore.asContextMethods(),
    llm: new SimpleCompletionImpl(
      deps.llm,
      ctx.effectiveModel,
      ({ input, output }) => {
        ctx.usageSink.llmInputTokens += input;
        ctx.usageSink.llmOutputTokens += output;
      },
      ctx.providerEntry,
    ),
  };

  // tools-as-code-api Lane B — attach the per-turn bridge to this batch's
  // ToolContext. `bind` reads the context lazily so the bridge sees the final
  // object (including this very `scriptTools` field). Lane E: the bridge's
  // inner-call events ride the same live queue as tool progress.
  const scriptTools: ScriptToolsApi | undefined = ctx.scriptToolBridge?.bind(
    () => toolCtx,
    pushLiveEvent,
  );
  const toolCtx: ToolContext = scriptTools ? { ...toolCtxBase, scriptTools } : toolCtxBase;

  // Run before_tool_call hooks; build exec list with effective args
  // Rejected tools get tool_end ok:false + an error tool_result sent back to LLM
  type Prepped = { toolCallId: string; name: string; args: unknown; rejected?: string };
  const prepped: Prepped[] = [];
  // `before_tool_call` rejections only — see `updateDenialStreak` in budgets.ts.
  let hookDenials = 0;
  const spanIds = new Map<string, string>();

  const observe = ctx.watcherTap.observe;
  const getHalt = ctx.watcherTap.getHalt;

  // Part 1 (C4) — the loop answers `tool_search` itself (D1-8); the rest is unchanged.
  const { batchCalls, searchResults } = yield* answerToolSearch(deps, ctx);

  for (const tc of batchCalls) {
    // /stop landed while an earlier call's hook was parked — see rejectAbortedCall.
    if (ctx.abortSignal.aborted) {
      prepped.push(yield* rejectAbortedCall(observe, tc));
      continue;
    }

    // §4 — the streamed arguments were unparseable and unrepairable. Never run
    // the tool with empty args; reject via the same Prepped.rejected path used
    // by hook/watcher rejections so the model gets a visible is_error result.
    if (tc.parseError !== undefined) {
      yield* emitToolRejection(observe, tc.toolCallId, tc.toolName, tc.parseError);
      prepped.push({
        toolCallId: tc.toolCallId,
        name: tc.toolName,
        args: tc.args ?? {},
        rejected: tc.parseError,
      });
      continue;
    }

    // §4 (remainder) + Lane 4a delta — the streamed arguments were REPAIRED,
    // so validate them against the tool's schema: stage-2 type coercion, then
    // the required-fields presence/type check w/ per-field feedback. Clean parses skip.
    if (tc.repair?.outcome === 'repaired') {
      const tool = deps.tools.get(tc.toolName);
      if (tool) {
        const validated = validateRepairedArgs(tool.schema, tc.args);
        tc.args = validated.args;
        if (validated.reason !== undefined) {
          yield* emitToolRejection(observe, tc.toolCallId, tc.toolName, validated.reason);
          prepped.push({
            toolCallId: tc.toolCallId,
            name: tc.toolName,
            args: tc.args ?? {},
            rejected: validated.reason,
          });
          continue;
        }
      }
    }

    // Ch.3d — step window + run-scoped refusals (`isDowngraded`, ./per-call-enforcement.ts).
    if (isDowngraded(ctx.dgRemaining, ctx.dgEnabled, ctx.dgTools, tc.toolName, tc.args)) {
      deps.observability?.recordSafetyBlock({
        traceId: ctx.traceId,
        code: 'tool_downgraded_post_untrusted_read',
        cause: tc.toolName,
      });
      yield* emitToolRejection(
        observe,
        tc.toolCallId,
        tc.toolName,
        deps.safety.injection.downgradeRejectionMessage,
      );
      prepped.push({
        toolCallId: tc.toolCallId,
        name: tc.toolName,
        args: tc.args,
        rejected: deps.safety.injection.downgradeRejectionMessage,
      });
      continue;
    }

    const overCap = yield* rejectOverCapEscalation(
      observe,
      tc,
      ctx.tierEscalationRef,
      deps.sessionEscalations,
      ctx.sessionKey,
    );
    if (overCap) {
      prepped.push(overCap);
      continue;
    }

    const beforeCall: Parameters<typeof enforceBeforeToolCall>[1] = {
      sessionId: ctx.sessionId,
      toolCallId: tc.toolCallId,
      toolName: tc.toolName,
      args: tc.args,
      allowedPlugins: ctx.allowedPlugins,
      traceId: ctx.traceId,
      ...(ctx.voiceOrigin ? { voiceOrigin: ctx.voiceOrigin } : {}),
      personalityId: ctx.personality.id,
      denyRules: ctx.personality.safety?.denyRules,
      ...approverSinkOf(ctx.decisions, ctx.sessionId, tc.toolCallId),
    };
    const beforeDecision = await ctx.charges.wrap(() =>
      enforceBeforeToolCall({ hooks: deps.hooks, observability: deps.observability }, beforeCall),
    );
    // ...or while THIS call's hook was parked: no tool_start for a call that cannot run.
    if (ctx.abortSignal.aborted) {
      prepped.push(yield* rejectAbortedCall(observe, tc));
      continue;
    }

    if (!beforeDecision.allowed) {
      hookDenials++;
      yield* emitToolRejection(observe, tc.toolCallId, tc.toolName, beforeDecision.reason);
      prepped.push({
        toolCallId: tc.toolCallId,
        name: tc.toolName,
        args: tc.args,
        rejected: beforeDecision.reason,
      });
      continue;
    }

    const effectiveArgs = beforeDecision.effectiveArgs;

    // MCP enabled policy — short-circuit if the server is disabled for this personality.
    const enabledError = checkMcpEnabled(deps.mcpPolicy, tc.toolName);
    if (enabledError) {
      deps.observability?.recordSafetyBlock({
        traceId: ctx.traceId,
        code: 'tool_blocked',
        cause: enabledError,
      });
      yield* emitToolRejection(observe, tc.toolCallId, tc.toolName, enabledError);
      prepped.push({
        toolCallId: tc.toolCallId,
        name: tc.toolName,
        args: effectiveArgs,
        rejected: enabledError,
      });
      continue;
    }

    // MCP reject_args policy — checked after hooks so modified args are evaluated.
    const rejectError = checkMcpRejectArgs(deps.mcpPolicy, tc.toolName, effectiveArgs);
    if (rejectError) {
      deps.observability?.recordSafetyBlock({
        traceId: ctx.traceId,
        code: 'tool_blocked',
        cause: rejectError,
      });
      yield* emitToolRejection(observe, tc.toolCallId, tc.toolName, rejectError);
      prepped.push({
        toolCallId: tc.toolCallId,
        name: tc.toolName,
        args: effectiveArgs,
        rejected: rejectError,
      });
      continue;
    }

    // AN-C1 — a `get_skill` call is an INVOCATION, distinct from assembly's
    // `exposed`. The rule lives in agent-loop/skill-telemetry.ts.
    recordSkillInvoked(deps.observability, tc.toolName, effectiveArgs, ctx.traceId);

    const spanId = deps.observability?.startSpan({
      traceId: ctx.traceId ?? '',
      kind: 'tool_call',
      name: tc.toolName,
      // `tool_call_id` is the only durable link from a stored span back to the
      // live tool_start/tool_end SSE events for the same call (the span id is
      // generated inside the store, and the map below is in-memory) — the web
      // Activity feed dedupes on it. Redaction keeps it at every level: the
      // `none` branch strips `args` specifically, not the whole bag.
      attrs: {
        args: JSON.stringify(effectiveArgs).slice(0, 4096),
        tool_call_id: tc.toolCallId,
      },
      obsConfig: ctx.obsConfig,
    });
    spanIds.set(tc.toolCallId, spanId ?? '');
    // v2: requiresApproval is ANNOUNCEMENT ONLY, NOT A GATE — this emits the
    // event then runs the tool regardless, and nothing consumes it. The real
    // gate is the `before_tool_call` approval hook, whose danger predicate flags
    // tools BY NAME (`APPROVAL_SURFACE_ALWAYS_ASK`, packages/wiring). v2.2 scope.
    const reqApprovalTool = deps.tools.get(tc.toolName);
    if (reqApprovalTool?.requiresApproval) {
      yield {
        type: 'tool_approval_required',
        toolCallId: tc.toolCallId,
        toolName: tc.toolName,
        args: effectiveArgs,
      };
    }

    observe({ type: 'tool_start', toolName: tc.toolName, args: effectiveArgs });
    yield {
      type: 'tool_start',
      toolCallId: tc.toolCallId,
      toolName: tc.toolName,
      args: effectiveArgs,
    };
    prepped.push({ toolCallId: tc.toolCallId, name: tc.toolName, args: effectiveArgs });
  }

  // Ch.6a — if observe() of any tool_start in this batch produced
  // a non-allow decision, mark every still-unrejected tool as
  // rejected and skip executeParallel. The decision was emitted
  // BEFORE the tool ran; we must not let it run anyway. This is
  // the bug Codex called out: the iteration-top check would only
  // fire AFTER the batch executed.
  const haltDuringBatch = consultWatcherHalt(getHalt);
  if (haltDuringBatch.halted) {
    for (const p of prepped) {
      if (p.rejected === undefined) {
        p.rejected = haltDuringBatch.rejectionReason;
      }
    }
  }

  // Execute only non-rejected tools; results keyed by toolCallId
  const execInputs = prepped
    .filter((p) => p.rejected === undefined)
    .map((p) => ({ toolCallId: p.toolCallId, name: p.name, args: p.args }));

  const batchStartedAt = Date.now();
  let toolsDone = false;
  const toolsPromise =
    execInputs.length > 0
      ? runToolsInTaintScope(ctx, () =>
          ctx.charges.wrap(() =>
            deps.tools.executeParallel(
              execInputs,
              toolCtx,
              ctx.allowedTools,
              ctx.filterOpts,
              ctx.opts.attachments,
            ),
          ),
        )
      : Promise.resolve([]);
  // Signal the drain loop when tools complete (success or error).
  toolsPromise.then(
    () => {
      toolsDone = true;
      progressQueueResolve?.();
      progressQueueResolve = null;
    },
    () => {
      toolsDone = true;
      progressQueueResolve?.();
      progressQueueResolve = null;
    },
  );
  // Drain live events (tool progress + inner-call start/end) while tools execute.
  while (!toolsDone || progressQueue.length > 0) {
    while (progressQueue.length > 0) {
      const ev = progressQueue.shift();
      if (ev) {
        yield ev;
      }
    }
    if (!toolsDone) {
      await new Promise<void>((r) => {
        progressQueueResolve = r;
      });
    }
  }
  // Item 7 / D17 — the ONE redaction site for executed results: secrets in
  // `value` OR `error` are redacted here, before anything reads a result —
  // the returnDirect early exit (its sibling tool_ends, persisted rows and
  // `done.text`), memory telemetry, spans, `tool_end`, `after_tool_call` and
  // the LLM-bound copy below. Once per result, so one `secret_in_tool_result`
  // event per affected result.
  const redact = (r: ToolResult): ToolResult =>
    redactToolResultSecrets(
      r,
      { redaction: deps.safety.redaction, observability: deps.observability },
      { personality: ctx.personality, traceId: ctx.traceId },
    );
  const execResults = (await toolsPromise).map((r) => ({ ...r, result: redact(r.result) }));
  const execResultMap = new Map(execResults.map((r) => [r.toolCallId, r]));
  // Part 1, D1-1 — a directly-called allowed tool that ran is loaded for the next step.
  await recordDirectLoads(deps, ctx, execInputs);

  // v2: returnDirect — skip LLM synthesis if a returnDirect tool succeeded
  const directResult = execResults.find((r) => {
    const t = deps.tools.get(r.name);
    return r.result.ok && t?.returnDirect;
  });
  if (directResult?.result.ok) {
    // `answer` is the persisted answer row's exact text — `done.text` must be it.
    const turn = {
      sessionId: ctx.sessionId,
      traceId: ctx.traceId,
      resultBudgetChars: deps.resultBudgetChars,
    };
    const direct = { toolCallId: directResult.toolCallId, value: directResult.result.value };
    const answer = await persistReturnDirect(deps.session, turn, prepped, execResultMap, direct);
    // Emit tool_end for all completed tools
    for (const r of execResults) {
      yield {
        type: 'tool_end',
        toolCallId: r.toolCallId,
        toolName: r.name,
        ok: r.result.ok,
        durationMs: r.durationMs ?? Date.now() - batchStartedAt,
        result: r.result.ok ? r.result.value : r.result.error,
        ...(r.result.ok && r.result.structured !== undefined
          ? { structured: r.result.structured }
          : {}),
        ...(r.result.ok ? {} : { error: r.result.error }),
      };
    }
    if (ctx.traceId) deps.observability?.endTrace(ctx.traceId, 'ok');
    deps.observability?.flush();
    yield* ctx.charges.drain(); // §5.2 — this batch's utility charges
    yield {
      type: 'done',
      text: answer,
      turnCount: ctx.turnCount,
      ...(ctx.traceId ? { traceId: ctx.traceId } : {}),
    };
    return { kind: 'return-direct', text: answer, turnCount: ctx.turnCount };
  }

  // Dry-run plan collection — record every executed tool call and track the cap.
  if (ctx.dryRun) {
    for (const input of execInputs) {
      ctx.dryRunState.plan.push({
        toolCallId: input.toolCallId,
        toolName: input.name,
        args: redactArgs(input.args, deps.safety.redaction.redactString),
      });
      ctx.dryRunState.callCount++;
      if (ctx.dryRunState.callCount >= ctx.dryRunState.cap) {
        // Count remaining tool calls in this batch that will be capped
        const remaining = execInputs.length - execInputs.indexOf(input) - 1;
        ctx.dryRunState.capped += remaining;
        break;
      }
    }
  }

  // Detect think_deeper tool success → set run-local tier escalation for the
  // next LLM call. D8/V17 — this is the site that SETS the flag, and its
  // `personality.provider === deps.llm.name` guard is deleted with the other
  // two: it made the escalation unreachable on every chained deployment (the
  // active name is `chain(a,b)`, which no personality can declare) and on every
  // plain-string declaration. Which model answers `deep` is the resolver's
  // business (`stream-step.ts`); the tool's job is only to ask.
  for (const r of execResults) {
    if (r.name === 'think_deeper' && r.result.ok) {
      const args = prepped.find((p) => p.toolCallId === r.toolCallId)?.args;
      recordEscalation(ctx.tierEscalationRef, deps.sessionEscalations, ctx.sessionKey, args);
      break;
    }
  }

  // Persist results + emit tool_end + build tool_result content blocks (original order)
  const toolResultContent: MessageContent[] = [...searchResults];
  // D7 — the batch's `ToolResult.images`, appended after every tool_result.
  const resultImageBlocks: MessageContent[] = [];
  // Ch.3d — set when any tool we ran this iteration was outputIsUntrusted.
  // Decremented at the *top* of the next iteration, so a downgraded tool in
  // the same iteration also catches against the counter we set below.
  let untrustedReadThisIteration = false;

  let localSuccessfulToolCalls = 0;

  for (const p of prepped) {
    let result: ToolResult;
    // Ch.3a — `result` carries the tool's own value (secret-redacted where
    // `execResults` resolves, nothing else) for tool_end events and
    // after_tool_call hooks (the user-visible chip and audit trail see what
    // the tool actually returned). `llmContent` is the LLM-
    // facing string — possibly wrapped in `<untrusted>…</untrusted>` —
    // and is what gets persisted to history so toLLMMessages() replays
    // the exact bytes the model saw on the prior turn.
    let llmContent: string;
    // Ch.3a — set when this result went through the injection pipeline, so the
    // delimiter fence below covers untrusted errors as well as untrusted values.
    let passedInjectionPipeline = false;

    if (p.rejected !== undefined) {
      result = { ok: false, error: p.rejected, code: 'execution_failed' };
      // Lane 1(c) — hook-authored rejection reasons ride the same ingestion
      // cap as executed results (a plugin hook can return arbitrary text).
      llmContent = capIngestedResult(p.rejected, deps.resultBudgetChars);
      // tool_end already emitted above. `after_tool_call` DOES fire, marked
      // `rejected`: a refusal absent from the evidence ledger silenced the
      // claims auditor twice over — the name still reached `toolNames`, so
      // `no_tools_at_all` could not fire, and that same name read as
      // write-capable activity that gated the `unsupported` finding away.
      // Nothing ran, so `durationMs` is 0 and the payload is identity only.
      await deps.hooks.fireVoid(
        'after_tool_call',
        {
          sessionId: ctx.sessionId,
          toolCallId: p.toolCallId,
          toolName: p.name,
          args: p.args,
          personalityId: ctx.personality.id,
          workingDir: ctx.workingDir,
          result,
          durationMs: 0,
          rejected: true,
        },
        ctx.allowedPlugins,
      );
    } else {
      const execResult = execResultMap.get(p.toolCallId);
      const durationMs = execResult?.durationMs ?? Date.now() - batchStartedAt;
      // Ch.3a provenance — the ONLY known-internal result on this branch is the
      // fallback we construct right here (the registry lost the call). It is
      // identified by its construction site, not by inspecting its text.
      const frameworkAuthored = execResult === undefined;
      // `execResult.result` was already redacted where `execResults` resolved;
      // only this framework-authored fallback is new here, so it takes the
      // same pass (a different result, never a second pass over one).
      result =
        execResult?.result ??
        redact({ ok: false, error: 'Tool result missing', code: 'execution_failed' });

      // P2-counters — a successful memory write, not a rejected/invalid call.
      // Uses `p.args` (the full, untruncated effectiveArgs), never the
      // span's truncated `attrs.args` JSON — see memory-telemetry.ts.
      recordMemoryWriteIfApplicable(deps.observability, p.name, p.args, result, ctx.traceId);

      const sid = spanIds.get(p.toolCallId);
      if (sid) {
        deps.observability?.endSpan(sid, result.ok ? 'ok' : 'error', {
          result_size_bytes: result.ok ? result.value.length : undefined,
          durationMs,
        });
      }
      observe({ type: 'tool_end', toolName: p.name, ok: result.ok });
      if (result.ok) localSuccessfulToolCalls++;
      yield {
        type: 'tool_end',
        toolCallId: p.toolCallId,
        toolName: p.name,
        ok: result.ok,
        durationMs,
        result: result.ok ? result.value : result.error,
        ...(result.ok && result.structured !== undefined ? { structured: result.structured } : {}),
        ...(result.ok ? {} : { error: result.error }),
      };
      // Aggregate tool-incurred costs (e.g. image generation, vision LLM calls)
      // into the session budget so /usage and budgetCapUsd see them.
      if (result.ok && result.cost_usd) {
        deps.sessionCosts.set(
          ctx.sessionKey,
          (deps.sessionCosts.get(ctx.sessionKey) ?? 0) + result.cost_usd,
        );
        yield {
          type: 'usage',
          inputTokens: 0,
          outputTokens: 0,
          estimatedCostUsd: result.cost_usd,
        };
      }
      await deps.hooks.fireVoid(
        'after_tool_call',
        {
          sessionId: ctx.sessionId,
          toolCallId: p.toolCallId,
          toolName: p.name,
          // `p.args` is the full, untruncated effective args — the same value
          // the memory-telemetry call above uses, never the span's truncated
          // `attrs.args` JSON.
          args: p.args,
          personalityId: ctx.personality.id,
          workingDir: ctx.workingDir,
          result: hookResult(result),
          durationMs,
        },
        ctx.allowedPlugins,
      );

      // v2.2 — push auto-metric for plugin tool invocations
      if (deps.onToolMetric) {
        const pluginId = deps.tools.getPluginId?.(p.name);
        if (pluginId) {
          deps.onToolMetric({
            pluginId,
            toolName: p.name,
            ok: result.ok,
            durationMs,
            sessionId: ctx.sessionId,
            turnId: String(ctx.turnCount),
          });
        }
      }

      // E5 — surface the touched filesystem path so subscribers (e.g. the
      // file-context injector's progressive discovery) can react to where
      // the agent is navigating without scanning every tool's args
      // themselves.
      const touchedPath = extractFilePath(p.args);
      if (touchedPath !== undefined) {
        await deps.hooks.fireVoid(
          'tool_end_with_path',
          {
            sessionId: ctx.sessionId,
            personalityId: ctx.personality.id,
            toolName: p.name,
            filePath: touchedPath,
            workingDir: ctx.workingDir,
          },
          ctx.allowedPlugins,
        );
      }

      llmContent = result.ok ? result.value : result.error;

      // Lane 1(c) — ingestion cap, applied BEFORE the untrusted wrap
      // (post-review FIX 7: capping the wrapped content could sever the
      // closing </untrusted> tag, leaving the fence open for everything
      // after it) and before the delimiter wrap so the END marker is never
      // cut off, and before persistence (see agent-loop/ingestion-cap.ts).
      llmContent = capIngestedResult(llmContent, deps.resultBudgetChars);

      // Ch.3a + 3c — provenance wrap + Tier-1 pattern check + optional Tier-2
      // LLM classifier. §V S6: unconditional — no personality knob skips it,
      // and neither does the ok/error discriminant. This was gated on
      // `result.ok` on the claim that errors are framework-authored; false for
      // exactly the tools the defense exists for — MCP tools declare
      // `outputIsUntrusted` and a server answering `isError: true` has its own
      // text lifted verbatim into `error` (extensions/tools-mcp). One boolean
      // bypassed both the wrap and the downgrade.
      //
      // Framework-authored is decided by construction site, never by reading
      // the string: `p.rejected` (handled above, never reaches here) and the
      // `Tool result missing` fallback flagged as `frameworkAuthored` above.
      // Everything else came from `executeParallel` and is indistinguishable
      // here from tool-authored text — `ToolResult` has no origin field and
      // `code` is tool-controlled — so it takes the fail-safe side.
      //
      // Wraps the already-capped content, so the wrapper (a small constant) is
      // the only growth past the budget and the fence always terminates.
      if (!frameworkAuthored) {
        const tool = deps.tools.get(p.name);
        if (tool?.outputIsUntrusted) {
          const untrusted: Parameters<typeof handleUntrustedResult> = [
            p.name,
            p.args,
            llmContent,
            ctx.personality,
            ctx.traceId,
            deps.safety,
            deps.observability,
            ctx.decisions?.sinkFor(p.toolCallId),
          ];
          const verdict = await ctx.charges.wrap(() => handleUntrustedResult(...untrusted));
          llmContent = verdict.wrappedContent;
          passedInjectionPipeline = true;
          if (verdict.containsInstructions) {
            deps.observability?.recordSafetyBlock({
              traceId: ctx.traceId,
              code: 'injection_detected',
              cause: verdict.reason ?? 'pattern-hit',
            });
            yield {
              type: 'tool_progress',
              toolName: p.name,
              message: `⚠ external content may contain instructions${verdict.reason ? ` (${verdict.reason})` : ''}`,
              audience: 'user',
            };
          }
          // Ch.3d — arms on the error path too; wrapping without arming still
          // lets the next call reach a dangerous tool.
          untrustedReadThisIteration = true;
        }
      }
    }

    const delimiterEnabled = ctx.personality.safety?.injectionDefense?.toolResultDelimiters ?? true;
    let finalContent: string;
    // Fence successes plus any error that carried untrusted content — the
    // escaping below is what stops attacker text forging a framework
    // delimiter, and that text is now reachable on the error path.
    if (delimiterEnabled && (result.ok || passedInjectionPipeline)) {
      const escaped = llmContent
        .replace(/===TOOL_RESULT_START/g, '=​==TOOL_RESULT_START')
        .replace(/===TOOL_RESULT_END/g, '=​==TOOL_RESULT_END');
      finalContent = `===TOOL_RESULT_START:${p.name}===\n${escaped}\n===TOOL_RESULT_END===`;
    } else {
      finalContent = llmContent;
    }

    // Persist what the LLM sees, delimiters included — stored bytes are the replay bytes (Lane 2b, #4555).
    await deps.session.appendMessage({
      sessionId: ctx.sessionId,
      role: 'tool_result',
      content: finalContent,
      toolCallId: p.toolCallId,
      toolName: p.name,
      traceId: ctx.traceId,
      // `result` is ok:false for a hook-rejected/blocked call too, so a
      // rejection persists as the failure it is.
      isError: !result.ok,
      ...toolCostFields(result, deps.turnUsage), // tool cost_usd — ../tool-cost
    });

    toolResultContent.push({
      type: 'tool_result',
      tool_use_id: p.toolCallId,
      content: finalContent,
      is_error: !result.ok,
    });

    if (result.ok && result.images) {
      resultImageBlocks.push(
        ...resultImageContent(result.images, ctx.steerVision?.images === true),
      );
    }
  }

  // D7/D8 — in-run message only; the persisted rows above hold no bytes.
  toolResultContent.push(...resultImageBlocks);

  yield* ctx.charges.drain(); // §5.2 — utility spend of the batch, its hooks and its classifier

  // Ch.3d — decrement the window, re-arm it (and the run taint) on an untrusted read.
  advanceDowngrade(ctx.dgRemaining, ctx.dgEnabled, ctx.dgTurns, untrustedReadThisIteration);

  // FW-9 — drain SteerSink at the iteration seam. Each entry becomes a
  // `[USER STEER]: <text>` text block (plus any UBP-012 attachment blocks the
  // model can read) appended to the tool_results user message. Also persisted
  // as a `user_steer` row for transcript fidelity. The text-end seam is
  // `foldTextEndSteers` (../steer.ts), called from agent-loop.ts.
  if (ctx.steerSink) {
    for (const entry of drainSteerEntries(ctx.steerSink)) {
      const built = steerContentBlocks(entry, ctx.steerVision);
      toolResultContent.push(...built.content);
      await persistSteer(deps.session, ctx.sessionId, ctx.traceId, entry, built.persisted);
    }
  }

  // Feed all tool results back to LLM as a single user message with content blocks
  ctx.llmMessages.push({ role: 'user', content: toolResultContent });

  return { kind: 'continue', successCount: localSuccessfulToolCalls, hookDenials };
}
