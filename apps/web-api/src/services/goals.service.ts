import {
  type AcceptanceSpec,
  EthosError,
  type Goal,
  type GoalAttempt,
  type GoalEvent,
  type GoalStore,
  type GoalVerificationStore,
  RETURNED_DIRECT_TOOL_RESULT,
  type SessionStore,
  type VerifierSpec,
} from '@ethosagent/types';
import type { CreatorSpecWire, GoalVerifierStatus } from '@ethosagent/web-contracts';
import {
  type CreatorGoalLimits,
  type CreatorSkipReason,
  checkCreatorSpec,
  type DraftChecksResult,
  type DraftChecksStart,
  formatSpecIssues,
  type VerifierMetrics,
} from '@ethosagent/wiring';
import type { EvidenceFace, GoalReviewPort } from './goal-review.service';
import { readVerifierStatus } from './goal-verifier-status';

/** Structural twin of `AskResult` (extensions/goal-runner/src/ask.ts), so web-api never names the runner. */
export type GoalAskResult =
  | { ok: true; qid: string }
  | { ok: false; reason: 'goal-not-running' }
  | { ok: false; reason: 'question-pending'; qid: string };

/** Structural twin of `AskState` (extensions/goal-runner/src/ask.ts `askState`). */
export interface GoalAskState {
  qid: string;
  question?: string;
  answer: string | null;
  pending: boolean;
  canAsk: boolean;
}

/**
 * The run-control half of the goal backend — exactly what GoalsService calls.
 * Structural, so web-api never names the concrete runner (ARCHITECTURE.md
 * Law 5): `GoalRunner` from `@ethosagent/goal-runner` satisfies it, and wiring
 * hands one over as `CreateAgentLoopResult.goals.executor`.
 */
export interface GoalExecutor {
  /** True only when `startGoal`/`resume` will actually execute attempts
   *  (`GoalRunner.canExecute`: a loop-bearing `runAttempt` is wired). */
  canExecute(): boolean;
  startGoal(goalId: string): Promise<void>;
  steer(goalId: string, message: string): boolean;
  /** `GoalRunner.ask`: a question sent through `steer` (extensions/goal-runner/src/ask.ts). */
  ask?(goalId: string, text: string): GoalAskResult;
  /** `GoalRunner.askState`: the latest question, its answer, and whether a new one may be sent. */
  askState?(goalId: string): GoalAskState | null;
  cancel(goalId: string): boolean;
  resume(goalId: string): Promise<boolean>;
  /** `GoalRunner.resumeApproved` (P28): start the parked goals whose approval is recorded and `owns` accepts. */
  resumeApproved?(owns?: (goal: Goal) => boolean): Promise<string[]>;
  /** `GoalRunner.draftChecks` (D13): plan an interrupted / needs_clarification goal with drafting, then park it for approval. */
  draftChecks?(goalId: string): Promise<DraftChecksStart>;
}

/**
 * A goal store and the executor that runs goals FROM that store, built
 * together by wiring (`buildAgentLoop` → `CreateAgentLoopResult.goals`). Pinned
 * by `accepts wiring's CreateAgentLoopResult.goals` in
 * `__tests__/goals-backend.test.ts`.
 */
export interface GoalsBackend {
  store: GoalStore;
  executor: GoalExecutor;
  /** The loop's own `GoalReviewService`, when verifier-first goals are composed on it (wiring `LoopGoals.review`). */
  review?: GoalReviewPort<'web' | 'cli'>;
  /** The rest of the verifier-first fields wiring composes on the loop (`LoopGoals`); see `wireGoals`. */
  verification?: Pick<GoalVerificationStore, 'latestDraft' | 'getLock' | 'listEvidence'> &
    Partial<Pick<GoalVerificationStore, 'saveDraft'>>;
  dockerAvailable?: () => Promise<boolean>;
  composed?: {
    configuredDrivers(): ReadonlySet<string>;
    /** Whether the verifier applies to a personality (`GoalVerification.verifies`): the gate for a creator spec. */
    verifies(personalityId: string): boolean;
    /** The skip rule a create with these limits would hit (`GoalVerification.creatorSkipReason`); a spec on it is refused. */
    creatorSkipReason(g: CreatorGoalLimits): CreatorSkipReason | null;
    evidence?: EvidenceFace;
    /** The rest of wiring's `GoalVerification` that `goals.verifierStatus` reads. */
    mode: 'off' | 'optional' | 'required';
    finishOnly: boolean;
    diskCapNote(): Promise<string | null>;
    judgeSlots: readonly { alias: string; family: string; role: 'cross' | 'same' }[];
    settings: { judge: { sameFamily: 'review' | 'allow' } };
    /** The warnings wiring raised composing the panel (`GoalVerification.panelWarnings`); shown, never re-derived. */
    panelWarnings: readonly { code: string; message: string }[];
  };
  /** Read-only verification metrics for a window in epoch ms; wiring `LoopGoals.metrics` (composed in every mode). */
  metrics?: (window: { since: number; until: number }) => Promise<VerifierMetrics>;
  /** Mode off, nothing waiting: the review face of past goals (evidence, reopen); wiring `LoopGoals.history` (P29). */
  history?: {
    verification: Pick<GoalVerificationStore, 'latestDraft' | 'getLock' | 'listEvidence'> &
      Partial<Pick<GoalVerificationStore, 'saveDraft'>>;
    review: GoalReviewPort<'web' | 'cli'>;
    evidence: EvidenceFace;
  };
}

export interface GoalsServiceOptions {
  /** Borrowed from the composition root — GoalsService never constructs a
   *  store or runner of its own, and never disposes this pair. Absent
   *  (onboarding, hosts without a loop) → reads are empty and create/resume
   *  are refused with `NOT_CONFIGURED`. */
  goals?: GoalsBackend;
  /**
   * The pair a goal for this personality runs on, when it is not the main one:
   * a team personality's goal belongs on its TEAM's loop (`ctx.teamId`, the
   * team board, team memory) — the same resolution a chat turn makes through
   * `loopForPersonality`. Returning undefined means "the main pair".
   */
  goalsFor?: (personalityId: string) => Promise<GoalsBackend | undefined>;
  /** Session store for reading tool-call results out of a goal's attempt
   *  sessions. When absent, `toolResult` returns `{ found: false }`. */
  sessionStore?: SessionStore;
  /**
   * Whether a check may carry a `command`, which the goal judge runs as the
   * goal personality's `terminal` would (`createAcceptanceCheckExecutor`,
   * packages/wiring/src/acceptance-check-executor.ts). Wired to
   * `ConfigService.goalCheckCommandsAllowed` (`goals.allowCheckCommands`).
   * Absent → false: a create carrying a command is refused.
   */
  allowCheckCommands?: () => Promise<boolean>;
}

/** Issues quoted in a refused creator spec's `cause` (same cap as goal-review.service `edit`). */
const MAX_SPEC_ISSUES = 5;

/** The refusal `create` throws for a command check while the key is off. */
function checkCommandsDisabled(): EthosError {
  return new EthosError({
    code: 'FORBIDDEN',
    cause:
      'Check commands are disabled. Set goals.allowCheckCommands: true in ~/.ethos/config.yaml to allow shell commands in goal checks.',
    action: 'Remove the verify command from each check, or enable goals.allowCheckCommands.',
  });
}

export class GoalsService {
  private goals: GoalsBackend | undefined;
  private readonly goalsFor: GoalsServiceOptions['goalsFor'];
  private sessionStore?: SessionStore;
  private readonly allowCheckCommands: () => Promise<boolean>;

  constructor(opts: GoalsServiceOptions) {
    this.goals = opts.goals;
    this.allowCheckCommands = opts.allowCheckCommands ?? (async () => false);
    this.goalsFor = opts.goalsFor;
    this.sessionStore = opts.sessionStore;
  }

  /** The pair a goal for `personalityId` belongs to: its team's, else the main one. */
  private async backendFor(personalityId: string | undefined): Promise<GoalsBackend | undefined> {
    if (personalityId === undefined) return this.goals;
    return (await this.goalsFor?.(personalityId)) ?? this.goals;
  }

  /** The pair that owns an EXISTING goal — resolved from the personality it was created for. */
  private async backendOf(goalId: string): Promise<GoalsBackend | undefined> {
    return this.backendFor(this.goals?.store.get(goalId)?.personalityId);
  }

  /**
   * The host sweep (P28): start every parked goal whose approval was recorded, each on the backend that OWNS it
   * (its team's loop, else the main one), so a goal resumes where its `ctx.teamId`, board and memory live.
   * `needs_review` goals are offered too: a retry queued by `goals review retry` lives there, and
   * `GoalRunner.resumeApproved` (extensions/goal-runner/src/index.ts) starts only those with a `pendingRetry`.
   */
  async resumeApproved(): Promise<string[]> {
    const started: string[] = [];
    const store = this.goals?.store;
    const parked = [
      ...(store?.list({ status: 'awaiting_approval' }) ?? []),
      ...(store?.list({ status: 'needs_review' }) ?? []),
    ];
    for (const goal of parked) {
      const backend = await this.backendFor(goal.personalityId);
      started.push(...((await backend?.executor.resumeApproved?.((g) => g.id === goal.id)) ?? []));
    }
    return started;
  }

  /**
   * The backend, but only if it will actually run a goal. Checked before any
   * row is written, so an unavailable executor can never leave a `running`
   * goal that nothing executes (pinned in `__tests__/goals-backend.test.ts`).
   */
  private requireExecution(goals: GoalsBackend | undefined): GoalsBackend {
    if (!goals?.executor.canExecute()) {
      throw new EthosError({
        code: 'NOT_CONFIGURED',
        cause: 'Goal execution is not available on this server.',
        action: 'Finish setup so the server runs an agent loop, then start the goal again.',
      });
    }
    return goals;
  }

  async get(id: string): Promise<{
    goal: Goal;
    events: GoalEvent[];
    attempts: GoalAttempt[];
    ask: GoalAskState | null;
  }> {
    const store = this.goals?.store;
    const goal = store?.get(id);
    if (!store || !goal) throw new Error(`Goal not found: ${id}`);
    const events = store.getEvents(id);
    const attempts = store.getAttempts(id);
    // The same backend `ask` resolves, so the state and the refusal follow one rule.
    const ask = (await this.backendOf(id))?.executor.askState?.(id) ?? null;
    return { goal, events, attempts, ask };
  }

  /** What is in force right now: docker, the disk-cap note, the judge panel (the main loop's). Read-only. */
  verifierStatus(): Promise<GoalVerifierStatus> {
    return readVerifierStatus(this.goals);
  }

  /** The last `sinceDays` (default 30) of verification metrics, ending now. */
  async metrics(sinceDays = 30): Promise<VerifierMetrics> {
    const metrics = this.goals?.metrics;
    if (!metrics) {
      throw new EthosError({
        code: 'NOT_CONFIGURED',
        cause: 'Goal metrics are not available on this server.',
        action: 'Finish setup so the server runs an agent loop with a goal store.',
      });
    }
    const until = Date.now();
    return metrics({ since: until - sinceDays * 86_400_000, until });
  }

  async list(opts?: { status?: string; limit?: number }): Promise<{ goals: Goal[] }> {
    const goals = this.goals?.store.list(opts as Parameters<GoalStore['list']>[0]) ?? [];
    return { goals };
  }

  async steer(id: string, message: string): Promise<{ ok: boolean }> {
    const goals = await this.backendOf(id);
    return { ok: goals?.executor.steer(id, message) ?? false };
  }

  /** Same backend resolution and visibility as `steer`; refusals come back as `{ ok: false, reason }`. */
  async ask(id: string, question: string): Promise<GoalAskResult> {
    const goals = await this.backendOf(id);
    return goals?.executor.ask?.(id, question) ?? { ok: false, reason: 'goal-not-running' };
  }

  async cancel(id: string): Promise<{ ok: boolean }> {
    const goals = await this.backendOf(id);
    return { ok: goals?.executor.cancel(id) ?? false };
  }

  async resume(id: string): Promise<{ ok: boolean }> {
    return { ok: await this.requireExecution(await this.backendOf(id)).executor.resume(id) };
  }

  /**
   * The "Draft checks" action: asks the goal's own backend; a backend without the member answers `unavailable`.
   * Answers once the goal is claimed, never when the planning turn ends (a turn takes minutes): the outcome is read from
   * the goal's events by the 3 s `goals.get` poll. Pinned by goals-draft-checks.test.ts "answers before the planning turn ends".
   */
  async draftChecks(id: string): Promise<DraftChecksResult> {
    const { executor } = this.requireExecution(await this.backendOf(id));
    const start = await executor.draftChecks?.(id);
    if (!start) return { ok: false, reason: 'unavailable' };
    if (!start.ok) return start;
    // A turn that fails is the run's to record (its goal status); nobody here awaits it, so it must not go unhandled.
    start.outcome.catch(() => undefined);
    return { ok: true };
  }

  /** Settings the goal creation form needs before it renders. */
  async settings(): Promise<{
    allowCheckCommands: boolean;
    verifierMode: 'off' | 'optional' | 'required';
  }> {
    return {
      allowCheckCommands: await this.allowCheckCommands(),
      verifierMode: this.goals?.composed?.mode ?? 'off',
    };
  }

  async create(input: {
    personalityId: string;
    goalText: string;
    title?: string;
    acceptanceCriteria?: {
      checks?: Array<{ description: string; command?: string }>;
      rubric?: Array<{ description: string; weight: number }>;
      threshold?: number;
    };
    verify?: boolean;
    verifierSpec?: CreatorSpecWire;
    maxAttempts?: number;
    maxCostUsd?: number;
    deadline?: string;
    maxToolCallsPerTurn?: number;
    maxIdenticalToolCalls?: number;
    allowDangerousToolCalls?: boolean;
    maxRecoveryAttempts?: number;
  }): Promise<{ goal: Goal }> {
    const backend = this.requireExecution(await this.backendFor(input.personalityId));
    const { store, executor } = backend;
    // Refuse the WHOLE create rather than drop the command: a check the user
    // wrote as "run this" must never be silently judged some other way.
    const hasCommand = (input.acceptanceCriteria?.checks ?? []).some(
      (c) => (c.command ?? '').trim() !== '',
    );
    if (hasCommand && !(await this.allowCheckCommands())) throw checkCommandsDisabled();
    // A creator spec is validated like a drafted one (checkCreatorSpec runs validateCheckSpec) and the
    // whole create is refused, no row written, on any refusal. Only the validated output is saved.
    // Pinned by __tests__/goals-create-verifier.test.ts "create refuses an invalid spec with its issues".
    const verifierSpec =
      input.verifierSpec === undefined ? undefined : this.checkSpec(backend, input).spec;
    const acceptanceCriteria: AcceptanceSpec | undefined = input.acceptanceCriteria
      ? {
          checks: (input.acceptanceCriteria.checks ?? []).map((c, i) => {
            const command = c.command?.trim();
            return {
              id: `check-${i}`,
              description: c.description,
              ...(command ? { command } : {}),
            };
          }),
          rubric: (input.acceptanceCriteria.rubric ?? []).map((r, i) => ({
            id: `rubric-${i}`,
            description: r.description,
            weight: r.weight,
          })),
          threshold: input.acceptanceCriteria.threshold ?? 0.8,
        }
      : undefined;

    const goal = store.create({
      userId: 'default-user',
      personalityId: input.personalityId,
      origin: 'web',
      title: input.title ?? input.goalText.slice(0, 80),
      goalText: input.goalText,
      ...(acceptanceCriteria !== undefined ? { acceptanceCriteria } : {}),
      ...(verifierSpec !== undefined ? { verifierSpec } : {}),
      ...(input.verify !== undefined ? { verify: input.verify } : {}),
      ...(input.maxAttempts !== undefined ? { maxAttempts: input.maxAttempts } : {}),
      ...(input.maxCostUsd !== undefined ? { maxCostUsd: input.maxCostUsd } : {}),
      ...(input.deadline !== undefined ? { deadline: input.deadline } : {}),
      ...(input.maxToolCallsPerTurn !== undefined
        ? { maxToolCallsPerTurn: input.maxToolCallsPerTurn }
        : {}),
      ...(input.maxIdenticalToolCalls !== undefined
        ? { maxIdenticalToolCalls: input.maxIdenticalToolCalls }
        : {}),
      ...(input.allowDangerousToolCalls !== undefined
        ? { allowDangerousToolCalls: input.allowDangerousToolCalls }
        : {}),
      ...(input.maxRecoveryAttempts !== undefined
        ? { maxRecoveryAttempts: input.maxRecoveryAttempts }
        : {}),
    });
    await executor.startGoal(goal.id);
    return { goal };
  }

  /** `checkCreatorSpec` for a web create; a refusal becomes the `EthosError` the route answers with. */
  private checkSpec(
    backend: GoalsBackend,
    input: {
      personalityId: string;
      verifierSpec?: CreatorSpecWire;
      acceptanceCriteria?: unknown;
      verify?: boolean;
      maxAttempts?: number;
      maxCostUsd?: number;
    },
  ): { spec: VerifierSpec } {
    const checked = checkCreatorSpec(input.verifierSpec, {
      configuredDrivers: backend.composed?.configuredDrivers() ?? new Set<string>(),
      verifies: backend.composed?.verifies(input.personalityId) ?? false,
      hasAcceptanceCriteria: input.acceptanceCriteria !== undefined,
      verify: input.verify,
      skip: backend.composed?.creatorSkipReason({
        origin: 'web',
        maxAttempts: input.maxAttempts,
        maxCostUsd: input.maxCostUsd,
      }),
    });
    if (checked.ok) return { spec: checked.spec };
    const r = checked.refusal;
    if (r.code === 'verifier_off') {
      throw new EthosError({
        code: 'FORBIDDEN',
        cause: r.message,
        action: 'Remove the verifier checks, or turn on goals.verifier.mode for this personality.',
      });
    }
    const issues =
      r.code === 'invalid'
        ? `: ${formatSpecIssues(r.issues, { max: MAX_SPEC_ISSUES, sep: '; ' })}`
        : '';
    throw new EthosError({
      code: 'INVALID_INPUT',
      cause: `${r.message}${issues}`,
      action: 'Fix the verifier checks, or create the goal without them.',
    });
  }

  async getGoal(id: string): Promise<Goal | null> {
    return this.goals?.store.get(id) ?? null;
  }

  async getEvents(goalId: string): Promise<GoalEvent[]> {
    return this.goals?.store.getEvents(goalId) ?? [];
  }

  async getEventsSince(goalId: string, afterSeq: number): Promise<GoalEvent[]> {
    const events = this.goals?.store.getEvents(goalId) ?? [];
    return events.filter((e) => e.seq > afterSeq);
  }

  /**
   * Read the real output of a tool call from a goal's attempt sessions.
   * The `tool_end` AgentEvent intentionally omits results; the authoritative
   * text lives as a `tool_result` message row in the attempt's session. We
   * scan each attempt's session for the row whose `toolCallId` matches, and
   * (best-effort) read the args/name from the assistant message that issued
   * the call. Returns `{ found: false }` when no session store is wired or
   * the call id is not located.
   */
  async toolResult(
    goalId: string,
    toolCallId: string,
  ): Promise<{ found: boolean; toolName?: string; input?: string; output?: string }> {
    const store = this.sessionStore;
    if (!store) return { found: false };

    const attempts = this.goals?.store.getAttempts(goalId) ?? [];
    for (const attempt of attempts) {
      const session = await store.getSessionByKey(attempt.sessionKey);
      if (!session) continue;
      const messages = await store.getMessages(session.id);

      const resultIdx = messages.findIndex(
        (m) => m.role === 'tool_result' && m.toolCallId === toolCallId,
      );
      const resultMsg = messages[resultIdx];
      if (!resultMsg) continue;
      // A returnDirect call's value is stored once, as the next assistant row;
      // its own row holds only the marker (RETURNED_DIRECT_TOOL_RESULT).
      const output =
        resultMsg.content === RETURNED_DIRECT_TOOL_RESULT
          ? (messages.slice(resultIdx + 1).find((m) => m.role === 'assistant')?.content ??
            resultMsg.content)
          : resultMsg.content;

      // Best-effort: pull args + name from the assistant message that issued
      // the call. The result row also carries toolName as a fallback.
      let toolName = resultMsg.toolName;
      let input: string | undefined;
      for (const m of messages) {
        const call = m.toolCalls?.find((c) => c.id === toolCallId);
        if (call) {
          toolName = call.name ?? toolName;
          input = JSON.stringify(call.input, null, 2);
          break;
        }
      }

      return {
        found: true,
        ...(toolName !== undefined ? { toolName } : {}),
        ...(input !== undefined ? { input } : {}),
        output,
      };
    }

    return { found: false };
  }
}
