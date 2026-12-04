import type { AgentEvent, ToolContext } from '@ethosagent/types';
import { SimpleCompletionImpl } from '../../simple-completion';
import type { buildScopedStorage } from '../scoped-storage';
import { toolsetNarrowingOf } from '../toolset-narrowing';
import type { ToolProcessingContext, ToolProcessingDeps } from './tool-processing';

/**
 * The batch-wide part of the `ToolContext` `processTools` hands every tool
 * (extracted from `processTools`; behaviour unchanged). `pushLiveEvent` feeds the
 * live progress queue, `readMtimes` is the session's FW-28 registry.
 */
export function buildToolCtxBase(
  deps: ToolProcessingDeps,
  ctx: ToolProcessingContext,
  pushLiveEvent: (event: AgentEvent) => void,
  sessionMtimes: ToolContext['readMtimes'],
  scopedStorage: ReturnType<typeof buildScopedStorage>,
) {
  return {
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
}
