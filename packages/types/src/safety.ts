import type { DecisionSink } from './decision';
import type { ToolContext } from './tool';

export interface InjectionVerdict {
  containsInstructions: boolean;
  confidence: number;
  reason?: string;
  source: 'llm' | 'pattern-fallback';
}

export type InjectionClassifier = (input: {
  content: string;
  /**
   * The personality whose turn produced the content, when the caller knows it
   * (core's `handleUntrustedResult`, packages/core/src/agent-loop/result-defense.ts,
   * always passes it). Optional and additive (plan decision-provider-personality
   * §7.2, PD6): a classifier that is not per-personality ignores it; one that
   * is (`createDecisionInjectionClassifier`, packages/wiring) treats a missing
   * or unknown id as "this personality enabled nothing".
   */
  personalityId?: string;
  /**
   * Where a decision site reports that it ran, for the turn's event stream
   * (plan decision-provider-personality §15.3, PD16). Core passes one only for
   * a personality that declares decision sites; it already carries the turn's
   * `traceId` and the judged `toolCallId`. Additive optional, the PD6 class: a
   * classifier that runs no decision site ignores it.
   */
  decisionSink?: DecisionSink;
}) => Promise<InjectionVerdict>;

export interface InjectionDefenseKit {
  prelude: string;
  /** §2 — shorter prelude variant used when a model's `promptBudget.compactPrelude`
   *  is set. Optional; context assembly falls back to `prelude` when absent. */
  preludeCompact?: string;
  downgradeRejectionMessage: string;
  sanitize(content: string): string;
  wrapUntrusted(input: { content: string; toolName: string; source?: string }): {
    content: string;
    strippedTokens: number;
  };
  shortPatternCheck(content: string): {
    containsInstructions: boolean;
    hits: Array<{ rule: string }>;
  };
  c2PatternCheck(content: string): { containsInstructions: boolean };
  resolveDowngradedTools(names?: string[] | 'auto'): Set<string>;
  /**
   * Ch.3d — true when THIS call's execution is contained off this machine (a
   * cloud sandbox), so the post-read step window does not pause it. It lifts
   * the window only: the run-scoped refusals and the run taint stay
   * (`isDowngraded` / `resolveRunDowngrade`,
   * packages/core/src/agent-loop/stages/per-call-enforcement.ts). Optional and
   * additive (not a frozen schema): absent, not `true`, or throwing → the
   * window applies. Wired by `buildAgentLoop` (packages/wiring) from
   * `containedExecWindowExempt` (@ethosagent/safety-injection). Pinned by
   * packages/core/src/__tests__/downgrade-contained-exec.test.ts.
   */
  downgradeWindowExempt?: (call: DowngradeWindowCall) => boolean;
  classifier?: InjectionClassifier;
}

/**
 * The call `InjectionDefenseKit.downgradeWindowExempt` judges: the tool, and
 * the fields `deriveWorkspaceKey` (./execution.ts) reads, so the predicate can
 * tell which backend this call's exec would reach.
 */
export type DowngradeWindowCall = Pick<
  ToolContext,
  'personalityId' | 'sessionKey' | 'rootSessionKey' | 'jobId'
> & { toolName: string };

export interface RedactionKit {
  redactPii(text: string, extraPatterns?: string[]): string;
  redactString(text: string): string;
  detectSecrets(text: string): Array<{ label: string }>;
}

/**
 * `writeDeny` — absolute paths / directory prefixes that may be READ but never
 * written, even when `write` covers them: the personality's own definition
 * (`personalityWriteDeny` in `packages/core/src/fs-reach.ts`). Optional and
 * additive; enforced by `ScopedStorage.check` in `@ethosagent/storage-fs`.
 *
 * `denyWhen` — a read+write deny predicate, set only on a shared turn: the
 * state dir bar the turn's own `files/`, `ui/`, `SOUL.md` and the skills, and
 * the private memory files (`sharedTurnPathDeny`, ./memory-paths.ts). A factory
 * MUST forward it; `ScopedStorage.check`/`checkSubtree` apply it to the
 * lexical path and every symlink-resolved hop. Checked by
 * `runAgentSafetyConformance` (packages/core/src/safety-conformance.ts).
 */
export type ScopedStorageFactory = (
  base: import('./storage').Storage,
  scope: {
    read: string[];
    write: string[];
    writeDeny?: string[];
    denyWhen?: import('./memory-paths').PrivatePathDeny;
  },
) => import('./storage').Storage;

export type WatcherDecision =
  | { action: 'allow' }
  | { action: 'pause' | 'force_approval' | 'terminate'; rule: string; reason: string };

export interface WatcherEvent {
  type: string;
  toolName?: string;
  ok?: boolean;
  inputTokens?: number;
  outputTokens?: number;
  args?: unknown;
}

export interface AgentWatcher {
  observe(event: WatcherEvent): WatcherDecision;
  resetTurn(): void;
}

/**
 * G4 — the composition root's declaration of whether tool calls are gated by an
 * approval policy. Core owns the enforcement *point* (the `before_tool_call`
 * modifying hook) but cannot see whether a policy was registered behind it, and
 * an embedder that registers nothing gets a fully working loop with no gating
 * and no signal. The posture is declared rather than inferred: `gated` is a
 * claim core verifies, `ungated` is an explicit, logged opt-out.
 */
export type ApprovalPosture =
  | { kind: 'gated'; policy: string }
  | { kind: 'ungated'; reason: string };

/**
 * Thrown when a loop declares `approvalPosture: { kind: 'gated' }` but no
 * `before_tool_call` modifying handler is registered by the time the first tool
 * call is dispatched. This is a wiring bug, not a user error — the declared
 * policy has no enforcement behind it. Per ARCHITECTURE.md §V S7 a boundary
 * violation surfaces as a typed error to the operator rather than failing
 * silently.
 */
export class ApprovalPostureError extends Error {
  readonly code = 'approval-posture' as const;
  readonly policy: string;

  constructor(policy: string) {
    super(
      `approval posture declared "gated" (policy: ${policy}) but no before_tool_call handler is registered — the declared policy has no enforcement behind it`,
    );
    this.name = 'ApprovalPostureError';
    this.policy = policy;
  }
}

export interface AgentSafety {
  injection: InjectionDefenseKit;
  redaction: RedactionKit;
  scopedStorageFactory: ScopedStorageFactory;
  /**
   * Required — see `ApprovalPosture`. Not optional by design: an optional field
   * defaults silently, which is the exact gap this declaration closes.
   */
  approvalPosture: ApprovalPosture;
  watcher?: AgentWatcher;
}

/**
 * The row identities of the published guarantee register
 * (`docs/content/security/security-boundary.md` and its mission rows subpage
 * `security-boundary/mission-guarantees.md`), in register order.
 *
 * WHY HERE. The register's *prose* lives in the doc and its *citations* live in
 * `.architecture-state.yaml` (`register_anchors`), which the architecture
 * validator already ties to the doc in both directions. Neither is importable
 * by code, so a surface that reports per-personality register status — the
 * character sheet — needs the identities in TypeScript. `@ethosagent/types` is
 * the only package every layer may import, and the register is a contract about
 * the boundary, which is what this package holds.
 *
 * WHY IT IS NOT A SECOND COPY. This list carries identities ONLY — no claims,
 * no enforcement points, no prose. `guarantee-register-ids.test.ts` asserts it
 * equals the `register_anchors` keys in `.architecture-state.yaml`, so
 * doc ↔ sidecar ↔ code is one validated chain rather than three lists that
 * agree today. Adding or withdrawing a guarantee fails that test until this
 * list is updated in the same commit — the same discipline as
 * `.personality-field-count`.
 */
export const GUARANTEE_IDS = [
  'G-TOOLS',
  'G-CAP',
  'G-FS',
  'G-NET',
  'G-INJ',
  'G-SEC',
  'G-RED',
  'G-APP',
  'G-EXEC',
  'G-WATCH',
  'G-CHAN',
  'G-AUDIT',
  'G-MEM',
  'G-WORLD-WRITE',
  'G-WORLD-AUD',
  'G-INIT-RO',
  'G-INIT-CFG',
  'G-MSN-GRANT',
  'G-MSN-SESSION',
  'G-MSN-LEVEL',
  'G-MSN-ACTIVE',
  'G-MSN-IRREV',
  'G-MSN-HARDLINE',
  'G-MSN-YOLO',
  'G-MSN-APPROVE',
  'G-MSN-OWNER',
  'G-MSN-CHARTER',
  'G-MSN-SURFACE',
  'G-MSN-TAP',
  'G-MSN-LEDGER',
  'G-MSN-BUDGET',
  'G-MSN-WAKE',
  'G-MSN-HOOK',
  'G-MSN-POSTURE',
  'G-MSN-NET',
  'G-MSN-BREAKER',
  'G-MSN-ACP',
  'G-MSN-GITREPO',
  'G-MSN-GITHOST',
  'G-MSN-CI',
  'G-MSN-EXEC',
  'G-MSN-VERIFY',
  'G-MSN-LOCK',
  'G-MSN-THINK',
  'G-MSN-LAND',
  'G-MSN-GOALAPPROVE',
  'G-MSN-BLOCKED',
  'G-MSN-WSFOLDER',
  'G-MSN-WSNET',
] as const;

/** One published guarantee's id. See {@link GUARANTEE_IDS}. */
export type GuaranteeId = (typeof GUARANTEE_IDS)[number];
