import {
  type CreatorGoalLimits,
  type CreatorSkipReason,
  canonicalJson,
  checkCreatorSpec,
  checkStrength,
  classifyTier,
  dropReporterOutputMatchers,
  dropRootOnlySetup,
  formatSpecIssues,
  grantInstallNetwork,
  INSTALL_LOCKFILES,
  junitReportWarnings,
  missionPrivateNetworkRefusal,
  type SpecIssue,
  sha256Hex,
  strictLockfileInstalls,
  validateCheckSpec,
} from '@ethosagent/goal-verifier';
import type {
  AcceptanceSpec,
  ExecutableCheck,
  Goal,
  GoalOrigin,
  GoalStore,
  GoalVerificationStore,
  Tool,
  ToolResult,
  TurnAudience,
  VerifierSpec,
} from '@ethosagent/types';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function jsonResult(value: unknown): ToolResult {
  return { ok: true, value: JSON.stringify(value, null, 2) };
}

type ErrorCode = Extract<ToolResult, { ok: false }>['code'];

function errorResult(error: string, code: ErrorCode): ToolResult {
  return { ok: false, error, code };
}

function deriveOrigin(raw: string | undefined): GoalOrigin {
  if (raw === 'cli') return 'cli';
  if (raw?.includes(':')) return raw as `${string}:${string}`;
  return 'web';
}

// ---------------------------------------------------------------------------
// goal_create
// ---------------------------------------------------------------------------

const CHECK_KEYS = new Set(['id', 'description', 'command']);

/**
 * Why `checks` is not a list of `AcceptanceCheck` items (`{ id, description,
 * command? }`, packages/types/src/goal.ts), or null when it is. An item's
 * `command` is run by the goal's judge (S1, plan openclaw-2026.9.6-gaps), so an
 * unknown shape is refused rather than cast.
 */
function checksError(checks: unknown): string | null {
  if (checks === undefined) return null;
  if (!Array.isArray(checks)) return 'acceptance_spec.checks must be an array';
  for (const [i, item] of checks.entries()) {
    if (typeof item !== 'object' || item === null || Array.isArray(item)) {
      return `acceptance_spec.checks[${i}] must be an object { id, description, command? }`;
    }
    const entries = Object.entries(item);
    const unknown = entries.find(([key]) => !CHECK_KEYS.has(key));
    if (unknown) return `acceptance_spec.checks[${i}] has an unknown key "${unknown[0]}"`;
    const { id, description, command } = item as Record<string, unknown>;
    if (typeof id !== 'string' || id.length === 0) {
      return `acceptance_spec.checks[${i}].id must be a non-empty string`;
    }
    if (typeof description !== 'string') {
      return `acceptance_spec.checks[${i}].description must be a string`;
    }
    if (command !== undefined && typeof command !== 'string') {
      return `acceptance_spec.checks[${i}].command must be a string`;
    }
  }
  return null;
}

interface CreateArgs {
  title: string;
  goal_text: string;
  acceptance_spec?: {
    checks?: unknown[];
    rubric?: unknown[];
    threshold?: number;
  };
  verify?: boolean;
  verifier_spec?: { checks?: unknown; rubric?: unknown; threshold?: unknown };
  max_attempts?: number;
  max_cost_usd?: number;
  deadline?: string;
}

/** Item descriptions shared by `goal_propose_checks` and `goal_create`'s `verifier_spec`. */
const CHECKS_DESC =
  'Executable checks. Each has id (lowercase slug), description, kind ' +
  "(test | command | http | sql | file) and the kind's fields, e.g. " +
  '{ id, kind: "test", description, run, lockFiles, report: "junit" } or ' +
  '{ id, kind: "command", description, run, stdout: { op: "contains", value } }. ' +
  'lockFiles lists only existing test files or fixtures that a check runs and the goal must not change; ' +
  'never lock README or docs just to satisfy validation, and never lock a file the goal will create, such as a ' +
  'lockfile in a new project; a test check may lock nothing when its tests are written by this goal.';
const RUBRIC_DESC =
  'Judged items for what a script cannot check: { id, description, weight, evidence: ' +
  '["diff" | "check_results" | "worker_summary" | "files:<path>"] }.';
const THRESHOLD_DESC = 'Weighted pass score, 0 to 1. Default 0.8.';

/** Issues listed in an `input_invalid` result, and the longest path shown for each. */
const MAX_ISSUES_SHOWN = 20;
const MAX_ISSUE_PATH = 120;

/** The `path: message` lines of a failed `validateCheckSpec`, capped. */
const formatIssues = (issues: readonly SpecIssue[]): string =>
  formatSpecIssues(issues, {
    max: MAX_ISSUES_SHOWN,
    sep: '\n',
    maxPath: MAX_ISSUE_PATH,
    showMore: true,
  });

/**
 * The room audience a goal with this origin runs under — `goalRoomAudience`
 * (packages/wiring/src/goal-audience.ts), bound to `gateway.private_chats` by
 * wiring. A goal has no audience column; its origin is the only carrier.
 */
export type GoalOriginAudience = (origin: GoalOrigin) => TurnAudience;

function createGoalCreate(
  store: GoalStore,
  onCreated?: (goalId: string) => void,
  originAudience?: GoalOriginAudience,
  verifier?: ProposeChecksDeps,
): Tool {
  return {
    name: 'goal_create',
    description:
      'Create a new goal for async execution by a personality. ' +
      'Returns the created goal object with its ID and initial status.',
    toolset: 'goals',
    maxResultChars: 5000,
    capabilities: {},
    schema: {
      type: 'object',
      required: ['title', 'goal_text'],
      properties: {
        title: { type: 'string', description: 'Short title for the goal' },
        goal_text: { type: 'string', description: 'Refined goal statement from intake' },
        acceptance_spec: {
          type: 'object',
          description:
            'AcceptanceSpec: { checks, rubric, threshold }. Optional — system derives if omitted.',
          properties: {
            checks: {
              type: 'array',
              items: {
                type: 'object',
                required: ['id', 'description'],
                additionalProperties: false,
                properties: {
                  id: { type: 'string' },
                  description: { type: 'string' },
                  command: {
                    type: 'string',
                    description:
                      "Shell command that must exit 0. Runs on this personality's execution backend under the terminal tool's checks, and only if the personality holds terminal.",
                  },
                },
              },
            },
            rubric: { type: 'array' },
            threshold: { type: 'number' },
          },
        },
        verify: {
          type: 'boolean',
          description:
            'false skips check verification for this goal under goals.verifier.mode optional. ' +
            'Set it only when the user asked to skip verification.',
        },
        verifier_spec: {
          type: 'object',
          required: ['checks', 'rubric'],
          description:
            'Executable checks and rubric items for this goal. A person approves them before work ' +
            'starts. Do not combine with acceptance_spec or verify: false.',
          properties: {
            checks: { type: 'array', description: CHECKS_DESC, items: { type: 'object' } },
            rubric: { type: 'array', description: RUBRIC_DESC, items: { type: 'object' } },
            threshold: { type: 'number', description: THRESHOLD_DESC },
          },
        },
        max_attempts: { type: 'number', description: 'Max retry attempts. Default 3.' },
        max_cost_usd: { type: 'number', description: 'Cost ceiling in USD.' },
        deadline: { type: 'string', description: 'ISO timestamp deadline.' },
      },
    },
    async execute(rawArgs, ctx) {
      const args = (rawArgs ?? {}) as Partial<CreateArgs>;
      if (typeof args.title !== 'string' || args.title.length === 0) {
        return errorResult('title must be a non-empty string', 'input_invalid');
      }
      if (typeof args.goal_text !== 'string' || args.goal_text.length === 0) {
        return errorResult('goal_text must be a non-empty string', 'input_invalid');
      }
      if (
        args.max_attempts !== undefined &&
        (typeof args.max_attempts !== 'number' || !Number.isFinite(args.max_attempts))
      ) {
        return errorResult('max_attempts must be a finite number', 'input_invalid');
      }
      if (
        args.max_cost_usd !== undefined &&
        (typeof args.max_cost_usd !== 'number' || !Number.isFinite(args.max_cost_usd))
      ) {
        return errorResult('max_cost_usd must be a finite number', 'input_invalid');
      }
      if (args.deadline !== undefined && typeof args.deadline !== 'string') {
        return errorResult('deadline must be a string', 'input_invalid');
      }
      if (args.verify !== undefined && typeof args.verify !== 'boolean') {
        return errorResult('verify must be a boolean', 'input_invalid');
      }
      const checksInvalid = checksError(args.acceptance_spec?.checks);
      if (checksInvalid) return errorResult(checksInvalid, 'input_invalid');
      // G1-6 (plan personality-memory-boundary): any turn a shared turn causes
      // is shared. A goal's runs derive their audience from its origin alone,
      // so a shared turn may only create a goal whose origin derives shared.
      // One with no room origin (a delegated child of a group turn records
      // `web`) would run private — refused. Without the derivation wired, no
      // origin can be proven shared, so every shared-turn goal is refused.
      // Pinned by extensions/tools-goals/src/__tests__/goal-audience.test.ts.
      const origin = deriveOrigin(ctx.origin);
      if (ctx.roomAudience === 'shared' && originAudience?.(origin) !== 'shared') {
        return errorResult(
          'goal_create is unavailable here: this turn belongs to a shared room, and a goal created ' +
            'from it would run with private memory. Ask for the goal in a private chat.',
          'not_available',
        );
      }
      // A spec passed here is the AGENT's draft, never the creator's: an LLM writes these arguments,
      // so it must not lock checks no person saw. It is saved as `draftedBy: 'agent'` and follows the
      // normal approval path (evaluateApproval: parks for a person unless autoApprove t0 admits a strong
      // T0 spec). checkCreatorSpec validates it, the same validateCheckSpec a proposed draft passes,
      // before any write. Pinned by goal-create-verifier.test.ts and goal-verifier
      // creator-spec.test.ts "an agent draft of a strong T0 spec still needs a person".
      let draftSpec: VerifierSpec | undefined;
      const rawSpec: unknown = args.verifier_spec;
      if (rawSpec !== undefined) {
        if (typeof rawSpec !== 'object' || rawSpec === null || Array.isArray(rawSpec)) {
          return errorResult('verifier_spec must be an object', 'input_invalid');
        }
        if (!verifier) {
          return errorResult('goal verification is off for this deployment', 'not_available');
        }
        const checked = checkCreatorSpec(
          { version: 1, ...rawSpec },
          {
            configuredDrivers: verifier.configuredDrivers,
            verifies: verifier.verifies?.(ctx.personalityId ?? 'default') ?? false,
            hasAcceptanceCriteria: args.acceptance_spec !== undefined,
            verify: args.verify,
            skip:
              verifier.skipReason?.({
                origin,
                maxAttempts: args.max_attempts,
                maxCostUsd: args.max_cost_usd,
              }) ?? null,
          },
        );
        if (!checked.ok) {
          const r = checked.refusal;
          if (r.code === 'verifier_off') return errorResult(r.message, 'not_available');
          const detail = r.code === 'invalid' ? `:\n${formatIssues(r.issues)}` : '';
          return errorResult(`${r.message}${detail}`, 'input_invalid');
        }
        draftSpec = checked.spec;
      }
      try {
        // ALWAYS the fallback today: nothing in the framework writes `userId`
        // into the run's ContextStore (see packages/core/src/context-store.ts —
        // the only `setContext` calls in the repo are tests and plugin tools).
        // Deliberately left as a read rather than deleted: it is the seam real
        // user scoping would use, and it must stay in step with web-api, which
        // creates and lists goals under a hardcoded 'default-user'
        // (apps/web-api/src/services/goals.service.ts). Writing a real id on
        // this side alone would key new goals to an owner those reads never ask
        // for.
        const userId = ctx.getContext?.('userId') ?? 'default-user';
        const goal = store.create({
          userId: typeof userId === 'string' ? userId : 'default-user',
          personalityId: ctx.personalityId ?? 'default',
          origin,
          title: args.title,
          goalText: args.goal_text,
          ...(args.acceptance_spec !== undefined
            ? { acceptanceCriteria: args.acceptance_spec as AcceptanceSpec }
            : {}),
          ...(args.verify !== undefined ? { verify: args.verify } : {}),
          ...(args.max_attempts !== undefined ? { maxAttempts: args.max_attempts } : {}),
          ...(args.max_cost_usd !== undefined ? { maxCostUsd: args.max_cost_usd } : {}),
          ...(args.deadline !== undefined ? { deadline: args.deadline } : {}),
        });
        // The draft is written before the runner starts (`onCreated`). If saveDraft throws, the goal row
        // exists with no run: recoverOrphans marks it `interrupted`, the user sees it, and nothing runs
        // unverified. Pinned by goal-create-verifier.test.ts "a saveDraft failure ...".
        if (draftSpec !== undefined && verifier) {
          verifier.verification.saveDraft({
            goalId: goal.id,
            spec: draftSpec,
            draftSha256: sha256Hex(canonicalJson(draftSpec)),
            draftedBy: 'agent',
            notes: 'drafted at creation (goal_create)',
          });
        }
        onCreated?.(goal.id);
        return jsonResult(goal);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        return errorResult(msg, 'execution_failed');
      }
    },
  };
}

// ---------------------------------------------------------------------------
// goal_status
// ---------------------------------------------------------------------------

interface StatusArgs {
  id?: string;
  limit?: number;
}

/**
 * Whether this turn may read `goal` (plan personality-memory-boundary G1,
 * verification round B13): only the calling personality's own goals (the same
 * `ctx.personalityId ?? 'default'` `goal_create` records), and on a shared turn
 * only goals whose origin derives shared — a goal that ran private may carry
 * private memory in its output. Without the derivation wired, no goal is
 * readable from a shared turn. Pinned by
 * extensions/tools-goals/src/__tests__/goal-audience.test.ts.
 */
export function goalReadable(
  goal: Goal,
  personalityId: string,
  shared: boolean,
  originAudience: GoalOriginAudience | undefined,
): boolean {
  if (goal.personalityId !== personalityId) return false;
  return !shared || originAudience?.(goal.origin) === 'shared';
}

function createGoalStatus(store: GoalStore, originAudience?: GoalOriginAudience): Tool {
  return {
    name: 'goal_status',
    description: 'Check the status and output of a goal. Omit id to list recent goals.',
    toolset: 'goals',
    maxResultChars: 10_000,
    capabilities: {},
    schema: {
      type: 'object',
      properties: {
        id: { type: 'string', description: 'Goal ID. Omit to list recent goals.' },
        limit: { type: 'number', description: 'Max goals to list when id is omitted. Default 10.' },
      },
    },
    async execute(rawArgs, ctx) {
      const args = (rawArgs ?? {}) as Partial<StatusArgs>;
      if (args.id !== undefined && typeof args.id !== 'string') {
        return errorResult('id must be a string', 'input_invalid');
      }
      if (
        args.limit !== undefined &&
        (typeof args.limit !== 'number' || !Number.isInteger(args.limit) || args.limit < 1)
      ) {
        return errorResult('limit must be a positive integer', 'input_invalid');
      }
      const personalityId = ctx.personalityId ?? 'default';
      const shared = ctx.roomAudience === 'shared';
      const readable = (goal: Goal) => goalReadable(goal, personalityId, shared, originAudience);
      try {
        if (args.id) {
          const goal = store.get(args.id);
          // Another personality's goal, or one a shared turn may not read,
          // answers exactly as a missing one.
          if (!goal || !readable(goal)) {
            return errorResult(`goal not found: ${args.id}`, 'input_invalid');
          }
          return jsonResult(goal);
        }
        const limit = args.limit ?? 10;
        const goals = store.list().filter(readable).slice(0, limit);
        return jsonResult(goals);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        return errorResult(msg, 'execution_failed');
      }
    },
  };
}

// ---------------------------------------------------------------------------
// goal_complete
// ---------------------------------------------------------------------------

interface CompleteArgs {
  summary: string;
  output_md: string;
  artifacts?: Record<string, unknown>;
}

function createGoalComplete(): Tool {
  return {
    name: 'goal_complete',
    description:
      'Mark the current goal as complete with a structured output. ' +
      'Only available inside goal runs.',
    toolset: 'goals',
    maxResultChars: 2000,
    capabilities: {},
    schema: {
      type: 'object',
      required: ['summary', 'output_md'],
      properties: {
        summary: { type: 'string', description: 'One-line summary of the outcome' },
        output_md: { type: 'string', description: 'Full markdown output' },
        artifacts: { type: 'object', description: 'Optional structured artifacts' },
      },
    },
    async execute(rawArgs) {
      const args = (rawArgs ?? {}) as Partial<CompleteArgs>;
      if (typeof args.summary !== 'string' || args.summary.length === 0) {
        return errorResult('summary must be a non-empty string', 'input_invalid');
      }
      if (typeof args.output_md !== 'string' || args.output_md.length === 0) {
        return errorResult('output_md must be a non-empty string', 'input_invalid');
      }
      // The actual handling happens through the before_goal_complete claiming hook
      // in the GoalRunner. This tool just needs to exist so the LLM can call it.
      return { ok: true, value: 'Goal completion signaled.' };
    },
  };
}

// ---------------------------------------------------------------------------
// goal_propose_checks
// ---------------------------------------------------------------------------

/** `goals.verifier.mode`. */
export type GoalVerifierMode = 'off' | 'optional' | 'required';

export interface ProposeChecksDeps {
  /** Draft rows (`SQLiteGoalStore` implements it). */
  verification: Pick<GoalVerificationStore, 'saveDraft' | 'getLock' | 'latestDraft'>;
  goals: Pick<GoalStore, 'get'>;
  /** Read per call, so a config reload takes effect. No `process.env` in tools. */
  mode: () => GoalVerifierMode;
  /** SQL drivers the deployment has configured (`validateCheckSpec`). */
  configuredDrivers: ReadonlySet<string>;
  /** Whether the verifier applies to a personality (wiring `GoalVerification.verifies`); false when absent. */
  verifies?: (personalityId: string) => boolean;
  /** The skip rule a goal with these limits would hit (wiring `GoalVerification.creatorSkipReason`); a spec on it is refused. */
  skipReason?: (g: CreatorGoalLimits) => CreatorSkipReason | null;
  /**
   * Which of `paths` exist in the goal's workspace now (wiring `GoalVerification.existingFiles`); null when the
   * workspace cannot be read. Absent or null leaves `lockFiles` as drafted (the lock build still refuses a missing one).
   */
  existingFiles?: (goal: Goal, paths: readonly string[]) => Promise<ReadonlySet<string> | null>;
  /**
   * Whether a judge panel exists (wiring `GoalVerification.judgeSlots.length > 0`). False drops the rubric from a
   * draft that has checks (no judge can score it). Absent: the panel is unknowable and the rubric is kept.
   */
  judgeConfigured?: () => boolean;
}

const NO_JUDGE_NOTE =
  'no judge model is configured, so the rubric items were dropped and the checks alone decide; configure a judge to assess them';

/**
 * A lock is built from files read out of the workspace when the checks are approved, so a `lockFiles` path the
 * goal will create (a lockfile in a new project) can never be locked. Removes each path that is not in `present`
 * from its test or command check; one note per path. Pure. A test check may be left with none: spec.ts readTest
 * accepts an absent or empty `lockFiles` (pinned by propose-checks-lockfiles.test.ts).
 */
function dropMissingLockFiles(
  spec: VerifierSpec,
  present: ReadonlySet<string>,
): { spec: VerifierSpec; notes: string[] } {
  const notes: string[] = [];
  const checks = spec.checks.map((c): ExecutableCheck => {
    if ((c.kind !== 'test' && c.kind !== 'command') || !c.lockFiles) return c;
    const missing = c.lockFiles.filter((p) => !present.has(p));
    if (missing.length === 0) return c;
    for (const p of missing) {
      notes.push(
        `check ${c.id} listed ${p} in lockFiles, but it does not exist yet, so it is not locked; only files that exist now can be locked`,
      );
    }
    return { ...c, lockFiles: c.lockFiles.filter((p) => present.has(p)) };
  });
  return { spec: notes.length === 0 ? spec : { ...spec, checks }, notes };
}

/** Same bound as a check description (goal-verifier spec.ts MAX_DESCRIPTION). */
const MAX_NOTES = 300;
const PLAN_SESSION_RE = /^goal:([^:]+):plan$/;

/**
 * The goal a planning session belongs to, or null for any other session key.
 * The session gate on `goal_propose_checks`: a worker attempt (`goal:<id>:attempt-n`)
 * or a chat session can never draft checks. Pinned by propose-checks.test.ts
 * "propose_checks refuses outside a planning session".
 */
export function goalIdFromPlanSession(sessionId: string): string | null {
  const m = PLAN_SESSION_RE.exec(sessionId);
  return m?.[1] ?? null;
}

interface ProposeArgs {
  checks?: unknown;
  rubric?: unknown;
  threshold?: unknown;
  notes?: unknown;
}

function createGoalProposeChecks(deps: ProposeChecksDeps): Tool {
  return {
    name: 'goal_propose_checks',
    description:
      'Planning phase only. Propose the executable acceptance checks and rubric items that decide ' +
      'whether this goal is done. Checks must FAIL now and PASS when the goal is done. ' +
      'Each call saves a new draft revision; a person approves a draft before work starts. ' +
      'Returns { rev, draftSha256, tier, warnings }, or the schema issues to fix.',
    toolset: 'goals',
    maxResultChars: 5000,
    capabilities: {},
    schema: {
      type: 'object',
      required: ['checks', 'rubric'],
      properties: {
        checks: {
          type: 'array',
          description: CHECKS_DESC,
          items: { type: 'object' },
        },
        rubric: {
          type: 'array',
          description: RUBRIC_DESC,
          items: { type: 'object' },
        },
        threshold: { type: 'number', description: THRESHOLD_DESC },
        notes: { type: 'string', description: 'Why these checks; shown to the approver.' },
      },
    },
    async execute(rawArgs, ctx) {
      const goalId = goalIdFromPlanSession(ctx.sessionKey);
      if (goalId === null) {
        return errorResult(
          'goal_propose_checks is only available inside a goal planning session',
          'not_available',
        );
      }
      if (deps.mode() === 'off') {
        return errorResult('goal verification is off for this deployment', 'not_available');
      }
      const args = (rawArgs ?? {}) as ProposeArgs;
      if (args.notes !== undefined && typeof args.notes !== 'string') {
        return errorResult('notes must be a string', 'input_invalid');
      }
      if (args.notes !== undefined && args.notes.length > MAX_NOTES) {
        return errorResult(`notes must be at most ${MAX_NOTES} chars`, 'input_invalid');
      }
      try {
        const goal = deps.goals.get(goalId);
        if (goal?.status !== 'planning') {
          return errorResult('this goal is not in its planning phase', 'not_available');
        }
        // Defence in depth: SQLiteGoalStore.lockChecks is the write-once owner.
        if (deps.verification.getLock(goalId) !== null) {
          return errorResult('checks already locked for this goal', 'not_available');
        }
        // The creator's own checks stay the latest draft: an agent draft would displace them.
        if (deps.verification.latestDraft(goalId)?.draftedBy === 'creator') {
          return errorResult('the creator supplied the checks for this goal', 'not_available');
        }
        const checked = validateCheckSpec(
          {
            version: 1,
            checks: args.checks,
            rubric: args.rubric,
            ...(args.threshold !== undefined ? { threshold: args.threshold } : {}),
          },
          { configuredDrivers: deps.configuredDrivers },
        );
        if (!checked.ok) {
          return errorResult(
            `checks are invalid:\n${formatIssues(checked.issues)}`,
            'input_invalid',
          );
        }
        const noPrivate = goal.origin?.startsWith('mission:')
          ? missionPrivateNetworkRefusal(checked.spec)
          : null;
        if (noPrivate !== null) return errorResult(noPrivate, 'input_invalid');
        let lockNotes: string[] = [];
        let drafted = checked.spec;
        const lockPaths = [
          ...new Set(
            drafted.checks.flatMap((c) =>
              c.kind === 'test' || c.kind === 'command' ? (c.lockFiles ?? []) : [],
            ),
          ),
        ];
        // Dropping the rubric leaves a valid spec when a check remains (validateCheckSpec: a rubric is optional);
        // its score is then 1 (verdict.ts `weightedScore` fallback), so the checks alone decide.
        if (
          deps.judgeConfigured?.() === false &&
          drafted.rubric.length > 0 &&
          drafted.checks.length > 0
        ) {
          const bare = validateCheckSpec(
            { ...drafted, rubric: [] },
            { configuredDrivers: deps.configuredDrivers },
          );
          if (!bare.ok) {
            return errorResult(
              `${NO_JUDGE_NOTE}\nchecks are invalid:\n${formatIssues(bare.issues)}`,
              'input_invalid',
            );
          }
          drafted = bare.spec;
          lockNotes = [...lockNotes, NO_JUDGE_NOTE];
        }
        if (deps.existingFiles && lockPaths.length > 0) {
          // Fail safe: a workspace that cannot be read leaves lockFiles as drafted.
          const present = await deps.existingFiles(goal, lockPaths).catch(() => null);
          if (present !== null) {
            const dropped = dropMissingLockFiles(drafted, present);
            if (dropped.notes.length > 0) {
              const again = validateCheckSpec(dropped.spec, {
                configuredDrivers: deps.configuredDrivers,
              });
              if (!again.ok) {
                return errorResult(
                  `${dropped.notes.join('\n')}\nchecks are invalid:\n${formatIssues(again.issues)}`,
                  'input_invalid',
                );
              }
              drafted = again.spec;
              lockNotes = [...lockNotes, ...dropped.notes];
            }
          }
        }
        // Judge a test run by its exit code, not its reporter's summary text; install as CI does, from the
        // lockfile (drafted-check-lint.ts). A workspace that cannot be read skips the install rewrite.
        const reporter = dropReporterOutputMatchers(drafted, goal.goalText ?? '');
        const lockfiles = deps.existingFiles
          ? await deps.existingFiles(goal, INSTALL_LOCKFILES).catch(() => null)
          : null;
        const strict = strictLockfileInstalls(reporter.spec, lockfiles ?? new Set());
        // The sandbox has no root: `playwright install --with-deps` would fail before any test runs.
        const rootless = dropRootOnlySetup(strict.spec);
        lockNotes = [...lockNotes, ...reporter.notes, ...strict.notes, ...rootless.notes];
        // A check runs on a fresh checkout: an install needs egress (install-network.ts); the approver sees the note.
        const { spec, note: networkNote } = grantInstallNetwork(rootless.spec);
        // A junit test check passes only if its run writes /out/junit.xml: warn the planner, never rewrite.
        const extraNotes = [
          ...lockNotes,
          ...(networkNote === null ? [] : [networkNote]),
          ...junitReportWarnings(spec),
        ];
        const saved = deps.verification.saveDraft({
          goalId,
          spec,
          draftSha256: sha256Hex(canonicalJson(spec)),
          draftedBy: 'agent',
          notes:
            [args.notes, ...extraNotes].filter((n) => n != null && n !== '').join('\n') || null,
        });
        const tier = classifyTier(spec);
        const warnings: string[] = [...extraNotes];
        if (spec.checks.length === 0) {
          warnings.push(
            deps.mode() === 'required'
              ? 'No executable checks: in required mode this goal cannot auto-complete without an executable check; it will wait for a human review.'
              : 'No executable checks: only the judged rubric decides this goal.',
          );
        } else if (!spec.checks.some((c) => checkStrength(c) === 'strong')) {
          warnings.push(
            "Every check is weak (exit code only): give a test or command check `baseline: fail_to_pass` and lock an existing test file it runs in lockFiles (it must fail before the change), or add a JUnit report, or an output matcher for what the goal itself says the program prints (never the test reporter's summary text).",
          );
        }
        return jsonResult({ rev: saved.rev, draftSha256: saved.draftSha256, tier, warnings });
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        return errorResult(msg, 'execution_failed');
      }
    },
  };
}

// ---------------------------------------------------------------------------
// Factory
// ---------------------------------------------------------------------------

export function createGoalTools(
  store: GoalStore,
  onCreated?: (goalId: string) => void,
  originAudience?: GoalOriginAudience,
  proposeChecks?: ProposeChecksDeps,
): Tool<unknown>[] {
  return [
    createGoalCreate(store, onCreated, originAudience, proposeChecks),
    createGoalStatus(store, originAudience),
    createGoalComplete(),
    ...(proposeChecks ? [createGoalProposeChecks(proposeChecks)] : []),
  ];
}
