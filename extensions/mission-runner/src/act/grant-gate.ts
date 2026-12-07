import type {
  BeforeToolCallPayload,
  BeforeToolCallResult,
  MissionCallEffect,
  MissionGateClass,
  MissionGrant,
  MissionLevel,
  MissionToolMetaTable,
} from '@ethosagent/types';
import { IRREVERSIBLE_CLASSES } from '../charter';
import type { MissionAudit } from '../tell/audit';
import { appendToolBlocked } from './blocked-audit';
import { normalizeComposePath } from './compose-path';
import { normalizeGitRemotePath } from './git-remote';
import type { MissionActGuard } from './guard';

/**
 * Maps the hook payload's `sessionId` (the session row id, not its key) to the mission that owns it,
 * or `null` (not a mission session). Bound in Task 2.5: id to key (`goal:<goalId>:<n>`) to goal to
 * `MissionStore.findBacklogByGoalId`, never from the goal row's `origin` (plan D-P2-3).
 */
export type MissionSessionResolver = (sessionId: string) => string | null | Promise<string | null>;

/**
 * Thrown by a `MissionSessionResolver` for a session that is a mission's by its tag (a goal whose
 * origin is `mission:*`) but that no backlog link resolves to a mission. The grant gate refuses it
 * `unresolved_session` instead of passing it through (plan 2.1 review S7); the decider lets it
 * propagate and the predicate refuses. Pinned by `mission-grant-gate-unresolved.test.ts`.
 */
export class UnresolvedSessionError extends Error {
  readonly code = 'unresolved_session';
  constructor(detail: string) {
    super(`unresolved_session: ${detail}`);
    this.name = 'UnresolvedSessionError';
  }
}

const L1: readonly MissionGateClass[] = ['workspace', 'pr_open', 'git_push', 'undo'];
const L2: readonly MissionGateClass[] = [...L1, 'pr_merge', 'git_merge'];
const L3: readonly MissionGateClass[] = [...L2, 'deploy', 'rollback'];
const L4: readonly MissionGateClass[] = [
  ...L3,
  'repo_create',
  'service_create',
  'spend',
  ...IRREVERSIBLE_CLASSES,
];

/**
 * Which classes of effect each level may perform at all (plan D7: the level bounds KINDS of effect,
 * the grant bounds WHERE). L0 executes nothing. The five irreversible classes need level 4 AND a
 * `hardline_allowed` entry. Enforcer: `grantCovers`; pinned by `mission-level-classes.test.ts`
 * and `mission-irreversible.test.ts`.
 */
export const LEVEL_ACTION_CLASSES: Readonly<Record<MissionLevel, readonly MissionGateClass[]>> = {
  0: [],
  1: L1,
  2: L2,
  3: L3,
  4: L4,
};

const IRREVERSIBLE = new Set<string>(IRREVERSIBLE_CLASSES);

/** The class when it is one of the five irreversible ones, else `null`. */
export function irreversibleClassOf(
  cls: MissionGateClass,
): (typeof IRREVERSIBLE_CLASSES)[number] | null {
  return IRREVERSIBLE.has(cls) ? (cls as (typeof IRREVERSIBLE_CLASSES)[number]) : null;
}

export type GrantVerdict = { ok: true } | { ok: false; code: string };
const no = (code: string): GrantVerdict => ({ ok: false, code });
const OK: GrantVerdict = { ok: true };

/**
 * `*` matches within ONE path segment (never `/`), the whole value must match, and the comparison is
 * case-insensitive (GitHub names are). `habit-*` matches `habit-a`, not `habitx`, not `habit-a/b`.
 */
function globMatches(pattern: string, value: string): boolean {
  const source = pattern
    .split('*')
    .map((part) => part.replace(/[.+?^${}()|[\]\\]/g, '\\$&'))
    .join('[^/]*');
  return new RegExp(`^${source}$`, 'i').test(value);
}

/** One name segment: letters, digits, `.`, `_`, `-`. No `%`, `?`, `#`, `/` or whitespace. */
const SEG = '[A-Za-z0-9._-]+';
/** `.` and `..` are path steps, never names. */
const isDots = (s: string): boolean => s === '.' || s === '..';

const GITHUB_TARGET = new RegExp(`^github:(${SEG})/(${SEG})$`);
const VERCEL_TARGET = new RegExp(`^deploy:vercel:(${SEG})$`);
const SERVICE_TARGET = new RegExp(`^service:(${SEG})$`);
const LOCAL_DEPLOY_TARGET = /^deploy:local:(\d{1,5}):([A-Za-z0-9._/-]+)$/;

/** A usd amount we can compare: finite and not negative. NaN, a string or -1 is never under a cap. */
const validUsd = (usd: unknown): usd is number =>
  typeof usd === 'number' && Number.isFinite(usd) && usd >= 0;

function githubCovers(grant: MissionGrant, target: string, create: boolean): GrantVerdict {
  const m = GITHUB_TARGET.exec(target);
  const gh = grant.github;
  if (m === null || gh === undefined) return no('out_of_grant');
  const [, org = '', repo = ''] = m;
  if (isDots(org) || isDots(repo)) return no('out_of_grant');
  if (org.toLowerCase() !== gh.org.toLowerCase()) return no('out_of_grant');
  if (create && gh.create !== true) return no('out_of_grant');
  return gh.repos.some((p) => globMatches(p, repo)) ? OK : no('out_of_grant');
}

/**
 * `git:<path>` names exactly the granted local bare repo. The granted remote is normalized
 * (`normalizeGitRemotePath`); the target is compared as given, so the caller must have normalized
 * it. A grant that is not an absolute path (a URL such as `https://github.com/...`, `~/x`) covers
 * nothing, and neither does a target that is not already in normal form.
 */
function gitCovers(grant: MissionGrant, target: string): boolean {
  if (grant.git === undefined) return false;
  const granted = normalizeGitRemotePath(grant.git.remote);
  return granted !== null && target === `git:${granted}`;
}

/**
 * Is `action` inside `grant` at `level`? Pure. Codes: `above_level` (class not allowed at this
 * level), `irreversible_not_granted` (class not named in `hardline_allowed`), `over_cap`,
 * `out_of_grant` (the target is not named). A `git:` target is compared exactly with the normalized
 * granted remote (`gitCovers`); the tool's meta (`GIT_PUSH_META`) normalizes the target.
 * Enforcer of "a mission tool call runs only inside the grant at its level"; pinned by
 * `mission-grant-gate.test.ts`, `mission-level-classes.test.ts`, `mission-irreversible.test.ts`.
 */
export function grantCovers(
  grant: MissionGrant,
  level: MissionLevel,
  action: MissionCallEffect,
): GrantVerdict {
  if (!LEVEL_ACTION_CLASSES[level].includes(action.class)) return no('above_level');
  const cls = action.class;
  if (irreversibleClassOf(cls) !== null) {
    const entry = grant.hardline_allowed?.find((h) => h.class === cls);
    if (entry === undefined) return no('irreversible_not_granted');
    // An amount we were not given cannot be shown to be under the cap.
    const needsAmount = cls === 'payment' || cls === 'domain_purchase';
    if (
      action.usd === undefined ? needsAmount : !validUsd(action.usd) || action.usd > entry.max_usd
    ) {
      return no('over_cap');
    }
    return OK;
  }
  switch (cls) {
    case 'workspace':
      return OK;
    case 'spend': {
      if (grant.spend === undefined) return no('out_of_grant');
      const cap = grant.spend.one_off_max_usd ?? grant.spend.usd_per_day;
      // An amount we were not given, or cannot compare, is not under the cap.
      return validUsd(action.usd) && action.usd <= cap ? OK : no('over_cap');
    }
    case 'deploy':
    case 'rollback': {
      const vercel = VERCEL_TARGET.exec(action.target);
      if (vercel) {
        const project = vercel[1] ?? '';
        if (isDots(project)) return no('out_of_grant');
        const ok = (grant.deploy ?? []).some(
          (d) => 'vercel' in d && d.vercel.projects.some((p) => globMatches(p, project)),
        );
        return ok ? OK : no('out_of_grant');
      }
      // `deploy:local:<port>:<compose>`: BOTH must be the granted ones. A target without the
      // compose part (the pre-3.2b `deploy:local:<port>`) matches nothing: fail closed.
      const local = LOCAL_DEPLOY_TARGET.exec(action.target);
      if (local) {
        const compose = normalizeComposePath(local[2]);
        const ok =
          compose === local[2] &&
          (grant.deploy ?? []).some(
            (d) =>
              'local' in d &&
              String(d.local.port) === local[1] &&
              normalizeComposePath(d.local.compose) === compose,
          );
        return ok ? OK : no('out_of_grant');
      }
      return no('out_of_grant');
    }
    case 'service_create': {
      const m = SERVICE_TARGET.exec(action.target);
      const named =
        m !== null &&
        !isDots(m[1] ?? '') &&
        (grant.services ?? []).some((p) => globMatches(p, m[1] ?? ''));
      if (!named) return no('out_of_grant');
      // A stated cost is irreversible spend (a sign-up is not refunded by archiving): it is judged
      // as a `payment`, so it needs a `hardline_allowed` payment entry and stays under its cap. A
      // cost we cannot compare (NaN, a string, negative) is never free. Pinned by
      // `packages/wiring/src/__tests__/mission-l4-create.test.ts`.
      if (action.usd === undefined || action.usd === 0) return OK;
      return grantCovers(grant, level, { ...action, class: 'payment' });
    }
    case 'repo_create':
      if (action.target.startsWith('git:')) {
        return grant.git?.create === true && gitCovers(grant, action.target)
          ? OK
          : no('out_of_grant');
      }
      return githubCovers(grant, action.target, true);
    default:
      // pr_open, pr_merge, git_push, git_merge, undo, workspace-adjacent classes: the target names the repo.
      // An `undo` of a deploy or service target (`deploy:*`, `service:*`) matches neither branch
      // below and is refused `out_of_grant`: fail closed until the undo path is built (Task 2.2/2.5).
      if (action.target.startsWith('git:')) {
        return gitCovers(grant, action.target) ? OK : no('out_of_grant');
      }
      return githubCovers(grant, action.target, false);
  }
}

export type MissionCallDecision =
  | { verdict: 'pass' }
  | { verdict: 'allow'; missionId: string; class?: MissionGateClass; target?: string }
  | {
      verdict: 'refuse';
      missionId: string;
      code: string;
      class?: MissionGateClass;
      target?: string;
    };

export interface DecideMissionCallDeps {
  sessionMission: MissionSessionResolver;
  guard: Pick<MissionActGuard, 'check'>;
  /** The merged table: `STATIC_TOOL_META` plus the mission tools' own (wiring merges). */
  meta: MissionToolMetaTable;
  /**
   * Is this class paused by the circuit breaker (`isClassPaused`, circuit-breaker.ts)? A paused class
   * that the grant would allow is refused `class_paused_by_breaker`. Absent: nothing is paused.
   * Pinned by `circuit-breaker.test.ts`.
   */
  paused?: (missionId: string, cls: MissionGateClass) => boolean;
}

/**
 * The one pure-ish decision about a tool call in a mission session (plan D-P2-4): `pass` for a
 * session that is not a mission's, otherwise `allow` or `refuse` with a code. Order: guard (the
 * mission must be actionable) then the tool's declared effect (`tool_unclassified` when it has none)
 * then `grantCovers`. Effect `none` is sandbox-local work: allowed at level 1+, refused at level 0
 * (a level-0 mission executes nothing). It never writes: the grant gate logs the refusal as
 * `tool_blocked`, and later deciders reuse this answer. Under YOLO a flagged out-of-grant call can
 * therefore leave two events, the gate's `tool_blocked` and the decider's `decision` refuse; the
 * plan allows both (they record different things: the block, and the decision not to ask).
 */
export async function decideMissionCall(
  deps: DecideMissionCallDeps,
  call: { sessionId: string; toolName: string; args: unknown },
): Promise<MissionCallDecision> {
  const missionId = await deps.sessionMission(call.sessionId);
  // A `null` answer is "not a mission's session" and passes. A goal session that carries a mission's
  // tag but resolves to no mission is the resolver's `UnresolvedSessionError`, never a `null`
  // (`createMissionSessionResolver`, packages/wiring/src/mission-act-wiring.ts).
  if (missionId === null) return { verdict: 'pass' };
  const refuse = (
    code: string,
    extra: { class?: MissionGateClass; target?: string } = {},
  ): MissionCallDecision => ({ verdict: 'refuse', missionId, code, ...extra });
  const guarded = await deps.guard.check(missionId);
  if (!guarded.ok) return refuse(`mission_not_actionable:${guarded.code}`);
  const { mission, charter } = guarded;
  const entry = Object.hasOwn(deps.meta, call.toolName) ? deps.meta[call.toolName] : undefined;
  if (entry === undefined) return refuse('tool_unclassified');
  if (entry.effect === 'refuse') return refuse(entry.code);
  if (entry.effect === 'none') {
    return mission.level >= 1 ? { verdict: 'allow', missionId } : refuse('above_level');
  }
  const args =
    call.args !== null && typeof call.args === 'object' && !Array.isArray(call.args)
      ? (call.args as Record<string, unknown>)
      : {};
  const effect = entry.classOf(args);
  if ('refuse' in effect) return refuse(effect.refuse);
  const covered = grantCovers(charter.grant, mission.level, effect);
  const meta = { class: effect.class, target: effect.target };
  if (!covered.ok) return refuse(covered.code, meta);
  // No taint check here: core does not pass run taint into before_tool_call (the taint scope is not
  // open while the hook runs), so this gate cannot refuse on it. MSN-003 is enforced by the tools:
  // `refuseIfTainted` (extensions/tools-missions/src/taint.ts), pinned by `mission-taint.test.ts`.
  if (deps.paused?.(missionId, effect.class) === true) {
    return refuse('class_paused_by_breaker', meta);
  }
  return { verdict: 'allow', missionId, ...meta };
}

/**
 * The exec tools a native mission goal turn is readmitted to (ADR 0015, G-MSN-EXEC). Each runs a
 * shell: with no routed backend the tool falls back to `bash -c` on the HOST, so the gate refuses
 * them `exec_not_contained` unless the call is shown to run in the box. Mirrors core's
 * `MISSION_CONTAINED_EXEC_TOOLS` (packages/core/src/agent-loop/audience.ts); wiring's
 * `mission-exec-census.test.ts` pins the two equal.
 */
export const CONTAINED_EXEC_TOOLS: readonly string[] = [
  'terminal',
  'run_code',
  'run_tests',
  'lint',
];

export interface MissionGrantGateDeps extends DecideMissionCallDeps {
  audit: Pick<MissionAudit, 'append'>;
  /**
   * Does this call's exec run in the mission's box (the turn personality's posture is a sandbox and
   * `goals` is a sandbox workload)? Asked only for {@link CONTAINED_EXEC_TOOLS}, only after the call
   * would otherwise be allowed. Required, so a gate cannot be built without answering it; a throw
   * refuses `gate_error`.
   */
  contained: (call: { sessionId: string; personalityId?: string }) => boolean | Promise<boolean>;
}

/**
 * The `before_tool_call` modifying handler that keeps a mission goal's tool calls inside its grant.
 * On a refusal it appends ONE `tool_blocked` event (actor `mission:<id>`, payload tool, class,
 * target, code, `gate: 'grant'`) BEFORE it returns `{ error }`, and the loop then skips execution
 * and persists an error `tool_result` (`mission-blocked-audit.test.ts`, which drives a real
 * AgentLoop). A call from a session that is not a mission's gets `{}` and no audit call.
 * It never writes a ledger row: handlers do not short-circuit (`fireModifying` runs every one), so
 * a later refusal could orphan an `intent`; only the code that performs an effect records it
 * (plan D-P2-1). A throw refuses: fail closed, with a FIXED message (the thrown text never reaches
 * the model). A throw after the mission is known appends a `tool_blocked` with code `gate_error`; a
 * throw in the resolver itself refuses with no event, because no mission is known to attach it to.
 * Limitation: other `before_tool_call` handlers still run after this one refuses
 * (`fireModifying`, packages/core/src/hook-registry.ts) and the merge keeps the first non-null
 * `error`, so registration order decides whose text the model sees. On a loop built by wiring this
 * gate is first: `createMissionActBinding` registers it at construction, straight after the hook
 * registry (`buildInfrastructure`), pinned by `packages/wiring/src/__tests__/mission-gate-first.test.ts`.
 * The refusal itself cannot be undone by a later handler.
 * Enforcer: this function plus `grantCovers`; pinned by `mission-grant-gate.test.ts`.
 */
export function createMissionGrantGate(
  deps: MissionGrantGateDeps,
): (payload: BeforeToolCallPayload) => Promise<BeforeToolCallResult> {
  return async (payload) => {
    let missionId: string | null;
    try {
      missionId = await deps.sessionMission(payload.sessionId);
    } catch (err) {
      if (err instanceof UnresolvedSessionError) {
        return { error: 'out of mission grant: unresolved_session' };
      }
      return { error: 'out of mission grant: gate_error (mission gate unavailable)' };
    }
    if (missionId === null) return {};
    const known = missionId;
    const audit = (code: string, extra: { class?: string; target?: string } = {}): boolean =>
      appendToolBlocked(deps.audit, known, 'grant', payload.toolName, code, extra);
    let decision: MissionCallDecision;
    try {
      decision = await decideMissionCall(
        { ...deps, sessionMission: () => known },
        { sessionId: payload.sessionId, toolName: payload.toolName, args: payload.args },
      );
      if (
        decision.verdict === 'allow' &&
        CONTAINED_EXEC_TOOLS.includes(payload.toolName) &&
        (await deps.contained({
          sessionId: payload.sessionId,
          ...(payload.personalityId !== undefined ? { personalityId: payload.personalityId } : {}),
        })) !== true
      ) {
        decision = {
          verdict: 'refuse',
          missionId: known,
          code: 'exec_not_contained',
          ...(decision.class !== undefined ? { class: decision.class } : {}),
          ...(decision.target !== undefined ? { target: decision.target } : {}),
        };
      }
    } catch {
      return {
        error: audit('gate_error')
          ? 'out of mission grant: gate_error'
          : 'out of mission grant: gate_error (audit_failed)',
      };
    }
    if (decision.verdict !== 'refuse') return {};
    if (!audit(decision.code, decision)) {
      // The call is refused either way; say the record is missing rather than lose the refusal.
      return { error: `out of mission grant: ${decision.code} (audit_failed)` };
    }
    return { error: `out of mission grant: ${decision.code}` };
  };
}
