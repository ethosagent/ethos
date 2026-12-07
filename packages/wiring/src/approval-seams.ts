// Production wiring for the two danger-predicate seams.
//
// `createDangerPredicate` accepts `getPersonality` (which personality's
// approval policy applies to this call) and `smartApprove` (the LLM reviewer
// behind `approvalMode: 'smart'`). Every entry point used to call it with
// NEITHER, so the mode dispatch always resolved to `manual` and
// `safety.denyRules` was never consulted — the config was inert. This module
// builds both seams out of what an entry point already has: the hook
// registries of the loops it owns, and the personality registry those loops
// resolve against.
//
// Cost posture: nothing here runs on the common path. The `session_start`
// handler is a single Map write per turn; the reviewer and its provider are
// constructed only when a flagged call actually reaches `approvalMode: smart`.

import type {
  BeforeToolCallPayload,
  ExecutionPosture,
  HookRegistry,
  LLMProvider,
  PersonalityConfig,
  PersonalityRegistry,
} from '@ethosagent/types';
import { createDangerPredicate, type DangerPredicate, type MissionAsk } from './danger-predicate';
import { createSmartApprover, type SmartApproverDecisionSite } from './smart-approver';
import { type SpokenConfirmationRecord, withSpokenConfirmation } from './spoken-confirmation';
import type { UsageMeter } from './usage-meter';

/**
 * Backstop on the session → personality map. Entries are added on
 * `session_start` and removed on `agent_done`, so the live size is the number
 * of in-flight turns — but a turn that dies without firing `agent_done` would
 * otherwise leak an entry for the process lifetime. Oldest-first eviction past
 * this bound costs a resolved session its personality (falling back to the
 * `manual` default), which is the safe direction to fail.
 */
const MAX_TRACKED_SESSIONS = 4096;

/**
 * Memoise a provider factory so the provider is constructed at most once, and
 * only when someone actually asks for it. Same shape as the completion
 * verifier's getter (`buildVerifierProviderGetter` in `./compose-tools`), but
 * takes the factory rather than a config so each caller keeps its own
 * construction path (the CLI's `createLLM` applies the auth-rotation pool).
 *
 * A failed construction is not cached — the next request retries instead of
 * pinning the caller to a dead handle.
 */
export function createLazyProvider(create: () => Promise<LLMProvider>): () => Promise<LLMProvider> {
  let pending: Promise<LLMProvider> | undefined;
  return () => {
    if (!pending) {
      pending = create();
      pending.catch(() => {
        pending = undefined;
      });
    }
    return pending;
  };
}

export interface CreateApprovalDangerPredicateOptions {
  /**
   * Hook registries of every loop whose turns reach this predicate. The
   * `before_tool_call` payload carries only a `sessionId`, so the personality
   * is learned from each loop's `session_start`.
   */
  hooks: ReadonlyArray<HookRegistry>;
  /** The registry those loops resolve personalities from. */
  personalities: PersonalityRegistry;
  /**
   * Lazy handle to the primary provider — see `createLazyProvider` above.
   * Only awaited when a flagged call reaches `approvalMode: 'smart'`.
   */
  getProvider: () => Promise<LLMProvider>;
  /** Model the smart reviewer runs on (the primary model today). */
  model: string;
  /**
   * Extra tools that always require approval, in every mode. Every
   * production caller — `apps/ethos/src/commands/serve.ts` and
   * `apps/desktop/src/main/serve.ts` (web modal),
   * `apps/ethos/src/commands/gateway.ts` (Slack card) and
   * `apps/ethos/src/terminal-approval.ts` (CLI / TUI / ACP) — passes
   * `APPROVAL_SURFACE_ALWAYS_ASK`, the set of tools that must never run
   * unprompted on a surface that can prompt. A caller with additional
   * deployment-specific tools to gate unions them in here. Under
   * `approvalMode: 'smart'` the predicate unions this with
   * `SMART_MODE_CONSEQUENTIAL_TOOLS` — under `manual` and `off` this is the
   * only non-hardline danger source apart from `LOCAL_POSTURE_CONSEQUENTIAL_TOOLS`
   * on a host-local posture (see `executionPostureFor`).
   */
  alwaysAsk?: ReadonlyArray<string>;
  /**
   * Verbal re-confirmations already given on an owner-trusted voice surface,
   * keyed by `toolCallId`. Optional — the spoken-confirmation gate is applied
   * either way; without this nothing is ever pre-confirmed, so a spoken
   * high-impact request always reaches the approval surface. A far-end
   * caller's voice is refused regardless of what this contains.
   */
  spokenConfirmations?: SpokenConfirmationRecord;
  /**
   * Forwarded to `createDangerPredicate` — lets a personality's
   * `approvalMode: 'off'` auto-approve flagged tools. Set by the gateway
   * systemLoop's unattended gate, from the operator key
   * `allowUnattendedDangerousTools` (`wireUnattendedApprovalGate`,
   * apps/ethos/src/unattended-approval-gate.ts), and by the operator's own
   * terminal (`wireTerminalApprovalGate`, apps/ethos/src/terminal-approval.ts).
   * Surfaces a remote sender or a browser reaches (web modal, Slack/Telegram
   * card, MCP export) leave it unset, so `off` stays `manual` there.
   */
  allowAutoApproveDangerousTools?: boolean;
  /**
   * Forwarded to `createDangerPredicate` (see `CreateDangerPredicateOptions.missionAsk`): answers a
   * call that would be asked, on a mission turn. Set only by `wireUnattendedApprovalGate` (trusted
   * turns); never by a surface a remote sender reaches. Pinned by
   * `__tests__/danger-predicate-mission-ask.test.ts` and
   * `apps/ethos/src/__tests__/unattended-approval-gate-mission-ask.test.ts`.
   */
  missionAsk?: MissionAsk;
  /** Forwarded to `createDangerPredicate` — see `CreateDangerPredicateOptions.onSmartDeny`. */
  onSmartDeny?: (payload: BeforeToolCallPayload, reason: string) => void | Promise<void>;
  /**
   * The smart reviewer's decision site (plan decision-provider-jev §8.2) —
   * `CreateAgentLoopResult.approverDecision` of the build whose loops these
   * are, so the approver shares that build's one provider handle. Absent → the
   * reviewer is exactly the LLM path. Present, the mode is still resolved per
   * call from the personality `getPersonality` below returned (plan
   * decision-provider-personality §7.3), so a personality that enables no
   * approver site gets exactly the LLM path too.
   */
  decision?: SmartApproverDecisionSite;
  /**
   * `CreateAgentLoopResult.executionPostureFor` of the build whose loops these
   * are — where each personality's shell tools actually run. Drives
   * `LOCAL_POSTURE_CONSEQUENTIAL_TOOLS` (S6 / D1(a)): under a host-local
   * posture `terminal`, `process_start`, `run_tests` and `lint` ask first.
   *
   * REQUIRED, deliberately, like `sshConfigured` on the posture resolver: an
   * optional field would let a surface forget it and silently leave a local
   * shell un-gated, with nothing failing. `tsc` names every call site instead.
   */
  executionPostureFor: (personalityId: string | undefined) => ExecutionPosture | undefined;
  /**
   * `CreateAgentLoopResult.usageMeter` of the build whose loops these are
   * (plan background-usage-accounting §5.4): the reviewer's provider is
   * metered as `smart_approver`, one usage-ledger row per review, charged to
   * the turn through the scope core opens around `before_tool_call`. Required
   * for the same reason as `executionPostureFor`: `tsc` names every surface.
   */
  usageMeter: Pick<UsageMeter, 'meter'>;
}

/**
 * Build the danger predicate an approval surface (web modal, Slack/Telegram
 * card) gates tool calls with, wired to the personality that is actually
 * running the turn.
 *
 * Registers two void hooks per supplied registry. Both are fire-and-forget
 * bookkeeping — neither can reject a turn.
 */
export function createApprovalDangerPredicate(
  opts: CreateApprovalDangerPredicateOptions,
): DangerPredicate {
  const activeBySession = new Map<string, string>();
  const riskClassifiers = opts.hooks.flatMap((h) => REGISTERED_RISK_CLASSIFIERS.get(h) ?? []);
  const approvalLookups = opts.hooks.flatMap((h) => {
    const lookup = REGISTERED_APPROVAL_LOOKUPS.get(h);
    return lookup ? [lookup] : [];
  });
  const requiresApproval = (name: string): boolean => approvalLookups.some((has) => has(name));

  for (const hooks of opts.hooks) {
    hooks.registerVoid('session_start', async (payload) => {
      if (!payload.personalityId) return;
      activeBySession.set(payload.sessionId, payload.personalityId);
      if (activeBySession.size > MAX_TRACKED_SESSIONS) {
        const oldest = activeBySession.keys().next();
        if (!oldest.done) activeBySession.delete(oldest.value);
      }
    });
    hooks.registerVoid('agent_done', async (payload) => {
      activeBySession.delete(payload.sessionId);
    });
  }

  // Deferred so a deployment where no personality declares `smart` never
  // constructs the reviewer — and therefore never constructs a provider.
  let approver: ReturnType<typeof createSmartApprover> | undefined;

  // Spoken-confirmation gate wraps the predicate on every approval surface.
  // Inert for typed turns (no `voiceOrigin` on the payload), so this costs
  // nothing until a surface actually speaks — and it is in place BEFORE
  // telephony can produce a far-end caller (voice V1a, eng-review D13).
  const predicate = withSpokenConfirmation(
    createDangerPredicate({
      ...(opts.alwaysAsk ? { alwaysAsk: opts.alwaysAsk } : {}),
      requiresApproval,
      ...(riskClassifiers.length > 0 ? { riskClassifiers } : {}),
      ...(opts.allowAutoApproveDangerousTools === true
        ? { allowAutoApproveDangerousTools: true }
        : {}),
      ...(opts.missionAsk ? { missionAsk: opts.missionAsk } : {}),
      ...(opts.onSmartDeny ? { onSmartDeny: opts.onSmartDeny } : {}),
      getPersonality: (payload): PersonalityConfig | undefined => {
        const id = activeBySession.get(payload.sessionId);
        // Unknown session (no `session_start` seen) → no personality, which is
        // the legacy `manual` default. Never guess a personality here: guessing
        // could apply another personality's `approvalMode: 'off'`.
        return id === undefined ? undefined : opts.personalities.get(id);
      },
      // The personality `getPersonality` resolved, so posture and approval
      // mode come from one personality. None resolved → the deployment
      // default's posture, which is what such a turn runs under.
      getExecutionPosture: (_payload, personality) => opts.executionPostureFor(personality?.id),
      smartApprove: (payload, reason, personality) => {
        approver ??= createSmartApprover({
          getProvider: async () =>
            opts.usageMeter.meter(await opts.getProvider(), 'smart_approver'),
          model: opts.model,
          ...(opts.decision ? { decision: opts.decision } : {}),
        });
        return approver(payload, reason, personality);
      },
    }),
    opts.spokenConfirmations ? { confirmations: opts.spokenConfirmations } : {},
  );

  // Core re-fires `before_tool_call` on hook-rewritten args with
  // `rewrittenFrom` set (`enforceBeforeToolCall`, @ethosagent/core), so a
  // surface that already asked about the proposed args asks again about the
  // ones that will run. Say so in the reason every surface renders.
  return async (payload) => {
    const reason = await predicate(payload);
    return reason !== null && payload.rewrittenFrom !== undefined
      ? `${reason}${REWRITTEN_ARGS_NOTE}`
      : reason;
  };
}

/**
 * Appended to the danger reason on the re-judge fire (see above). A prompt
 * shown twice for one call otherwise reads as a glitch, and an Allow on the
 * first one does not cover what a hook rewrote the call into.
 */
export const REWRITTEN_ARGS_NOTE =
  ' — asked again: a before_tool_call hook rewrote the arguments, and this approval is for the rewritten arguments shown';

/**
 * The refusal for a call outside the personality's allowlist — the same text
 * `DefaultToolRegistry.executeParallel` refuses it with — or `null`, from
 * `AgentLoop.isToolPermitted` (packages/core/src/agent-loop/tool-permitted.ts).
 * Every approval surface passes it as `refusedAnyway` so no human is asked
 * about a call that will be refused anyway: the chat cards and the terminal
 * prompt (`createSlackApprovalHook`, apps/ethos/src/approval-coordinator.ts)
 * and the web modal (`createWebApprovalHook`,
 * apps/web-api/src/services/approval-hook.ts). A loop without
 * that method, or one that throws, answers `null`: the call is then asked
 * about as before, which is the safe direction.
 */
export function notPermittedRefusal(loop: {
  isToolPermitted?: (toolName: string, personalityId?: string) => boolean;
}): (payload: BeforeToolCallPayload) => string | null {
  return (payload) => {
    try {
      if (loop.isToolPermitted?.(payload.toolName, payload.personalityId) !== false) return null;
    } catch {
      return null;
    }
    return `Tool ${payload.toolName} is not permitted for this personality`;
  };
}

/** Combine refusal checks: the first non-null reason wins. */
export function firstRefusal(
  ...checks: ReadonlyArray<(payload: BeforeToolCallPayload) => string | null>
): (payload: BeforeToolCallPayload) => string | null {
  return (payload) => {
    for (const check of checks) {
      const reason = check(payload);
      if (reason !== null) return reason;
    }
    return null;
  };
}

/**
 * Per-call risk classifiers (plan 08 D13), keyed by the loop's hook registry. `composeAllTools`
 * registers the desktop classifier on the registry of the loop it builds, and every approval surface
 * (web, CLI, Slack, Telegram, unattended) builds its predicate over that same registry, so they all
 * pick it up here without each host forwarding it. A WeakMap: it lives and dies with the registry.
 * Pinned by packages/wiring/src/__tests__/approval-seams.test.ts.
 */
const REGISTERED_RISK_CLASSIFIERS = new WeakMap<HookRegistry, DangerPredicate[]>();

export function registerRiskClassifiers(
  hooks: HookRegistry,
  classifiers: ReadonlyArray<DangerPredicate>,
): void {
  REGISTERED_RISK_CLASSIFIERS.set(hooks, [
    ...(REGISTERED_RISK_CLASSIFIERS.get(hooks) ?? []),
    ...classifiers,
  ]);
}

/**
 * `Tool.requiresApproval` lookups (basis-existing-issues D2), keyed by the
 * loop's hook registry like {@link registerRiskClassifiers}. `buildInfrastructure`
 * registers one over the loop's tool registry, so every approval surface that
 * builds its predicate over that registry flags a `requiresApproval` tool
 * without each host forwarding the registry. The lookup is live: a tool
 * registered later (a plugin) is seen. Pinned by
 * approval-seams.entry-points.test.ts.
 */
const REGISTERED_APPROVAL_LOOKUPS = new WeakMap<HookRegistry, (toolName: string) => boolean>();

export function registerToolApprovalLookup(
  hooks: HookRegistry,
  requiresApproval: (toolName: string) => boolean,
): void {
  REGISTERED_APPROVAL_LOOKUPS.set(hooks, requiresApproval);
}
