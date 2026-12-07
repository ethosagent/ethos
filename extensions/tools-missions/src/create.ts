import type {
  MissionActor,
  MissionToolEffect,
  Tool,
  ToolContext,
  ToolResult,
} from '@ethosagent/types';
import type { MissionCallRef } from './git';
import { type GitHubTokenPort, github, type PrNetSeams, parseRepo, str, tokenOrNull } from './pr';
import { asRecord, inputInvalid, missionActor } from './shared';
import { refuseIfTainted } from './taint';

/**
 * `repo_create` and `service_create`: the level-4 creates (plan Task 5.2, D7).
 *
 * Guarantees and their enforcers:
 * - "A repo is created only when the grant says `github.create: true` and names the repo": judged
 *   BEFORE the call by the grant gate, `grantCovers` -> `githubCovers(.., create = true)`
 *   (extensions/mission-runner/src/act/grant-gate.ts) over `REPO_CREATE_META`. Pinned by
 *   packages/wiring `mission-l4-create.test.ts` "is allowed only with grant.github.create: true".
 *   Level 4 itself is `LEVEL_ACTION_CLASSES` (same file); the real cap `MAX_AVAILABLE_LEVEL` is 3, so level 4 is refused.
 * - "A service is created only when its name is in `grant.services`, and a paid one only within the
 *   `hardline_allowed` payment cap": `grantCovers` (`service_create` case, which hands a cost above
 *   zero to the `payment` check). Pinned by `mission-l4-create.test.ts` "irreversible spend stays
 *   within the hardline_allowed caps".
 * - "Recorded before it happens, settled after": `ledger.run` writes the intent row, then runs the
 *   effect ("records intent, creates a private repo", create.test.ts).
 * - "No credential or provider, nothing recorded": `no_github_credential` / `no_service_provider`
 *   are answered before `ledger.run` (create.test.ts).
 * - "Undo archives, never deletes": `createRepoCreateUndoPort` sends one PATCH `archived: true`;
 *   `ServicePort` has an `archive` and no delete. Pinned by create.test.ts "undo ARCHIVES".
 * - "The credential is never in a row or in text the model sees": the token goes only into the
 *   `Authorization` header (`github`, pr.ts); a GitHub error body is never echoed (create.test.ts).
 * - "A service call states its cost": `SERVICE_CREATE_META.classOf` and the tool both refuse a missing
 *   `usd` as `usd_required`, so the payment cap in `grantCovers` cannot be dodged by omitting it
 *   (create.test.ts "usd is required").
 * - "A paid service holds budget first": with `usd > 0` the tool takes a hold through `budget.reserve`
 *   and links it as `reservationId` before `ledger.run`; a refused or absent budget port is refused and
 *   nothing is recorded or created (create.test.ts "a refused hold means no row and no create call").
 * - "A quote above the stated cost stops the create": when `ServicePort.quote` answers, the effect
 *   refuses `cost_understated` before `create` (create.test.ts "a quote above the stated usd").
 * - "A repo create with no answer is not settled failed": an unreachable GitHub or a 422 (name exists)
 *   leaves the intent row open; `createRepoCreateProbe` (GET /repos/{org}/{repo}) settles it at
 *   reconcile (create.test.ts "a timeout", "a 422", "the repo_create probe").
 * Limitation: the repo is always private and empty; nothing here pushes to it.
 * Limitation: `repo_create` posts to `/orgs/{org}/repos`, so a personal-account owner is not supported:
 * GitHub answers 404 and the tool says so (create.test.ts "a 404 from POST /orgs").
 * Limitation: production binds neither port yet: the token port answers `no_github_credential`
 * (plan H1) and the service port answers `no_service_provider` (`UNBOUND_SERVICES`, wiring).
 * Limitation: the service cost is the caller's estimate (`usd`), an unverified one unless the provider
 * implements `ServicePort.quote`; without a quote this tool cannot see what the provider bills.
 * Limitation: `pr_open` (pr.ts) has the same timeout-settles-failed gap; not changed here.
 */

export interface CreateRecordInput {
  missionId: string;
  actor: MissionActor;
  goalId?: string;
  toolName: 'repo_create' | 'service_create';
  class: 'repo_create' | 'service_create';
  target: string;
  reversible: true;
  undoRecipe: RepoCreateRecipe | ServiceCreateRecipe;
  /** The budget hold of a paid service; the ledger settles it with the action. */
  reservationId?: string;
  idempotencyKey: string;
}

export interface RepoCreateRecipe {
  kind: 'repo';
  repo: string;
}
export interface ServiceCreateRecipe {
  kind: 'service';
  name: string;
}

/** The slice of `MissionActionLedger` these tools use; the real ledger satisfies it structurally. */
export interface CreateLedgerPort {
  run(
    input: CreateRecordInput,
    effect: () => Promise<{ state?: 'done' | 'failed'; result?: unknown; costUsd?: number }>,
  ): Promise<{ status: string; action: { id: string } }>;
}

export type ServiceAnswer = { ok: true; ref?: string } | { ok: false; code: string };

/**
 * Whatever signs up for and archives a named service. Deliberately no `delete`: undo archives.
 * Unbound in production until a provider exists (`UNBOUND_SERVICES`, packages/wiring).
 */
export interface ServicePort {
  /** False when no provider is bound: the tool then answers `no_service_provider` and records nothing. */
  available(): Promise<boolean>;
  create(missionId: string, name: string): Promise<ServiceAnswer>;
  archive(missionId: string, name: string): Promise<ServiceAnswer>;
  /**
   * Optional: what the provider will bill for `name`. `null`: no quote (the stated `usd` stays an
   * unverified estimate). A quote above the stated `usd` refuses `cost_understated` before `create`.
   */
  quote?(name: string): Promise<{ usd: number } | null>;
}

/** `MissionBudget.reserve` satisfies it (same shape as deploy.ts `DeployBudgetPort`). */
export interface ServiceBudgetPort {
  reserve(input: {
    missionId: string;
    actor: MissionActor;
    usd: number;
    ttlMs: number;
  }): Promise<{ ok: true; reservation: { id: string } } | { ok: false; code: string }>;
}

/** How long a paid service's hold counts when its action never settles. */
const SERVICE_HOLD_TTL_MS = 60 * 60_000;

export interface CreateDeps {
  ledger: CreateLedgerPort;
  tokens: GitHubTokenPort;
  resolveMission(ctx: ToolContext): MissionCallRef | null | Promise<MissionCallRef | null>;
  net?: PrNetSeams;
}

export interface ServiceCreateDeps {
  ledger: CreateLedgerPort;
  services: ServicePort;
  /** Absent: a paid service is refused `budget_unavailable` (fail closed); a free one needs none. */
  budget?: ServiceBudgetPort;
  resolveMission(ctx: ToolContext): MissionCallRef | null | Promise<MissionCallRef | null>;
}

export type CreateUndoResult = { ok: true; result?: unknown } | { ok: false; error: string };

const NAME = /^[A-Za-z0-9._-]{1,100}$/;
const validName = (v: unknown): v is string =>
  typeof v === 'string' && NAME.test(v) && !/^\.+$/.test(v);

/** The grant-gate declaration of `repo_create`: class `repo_create`, target `github:<org>/<repo>`. */
export const REPO_CREATE_META: MissionToolEffect = {
  effect: 'class',
  classOf(args) {
    const repo = parseRepo(args.repo);
    return repo === null
      ? { refuse: 'repo_unreadable' }
      : { class: 'repo_create', target: `github:${repo}` };
  },
};

/**
 * The grant-gate declaration of `service_create`: class `service_create`, target `service:<name>`,
 * and the stated cost. A cost that is present but not a finite number >= 0 is refused rather than
 * read as free.
 */
export const SERVICE_CREATE_META: MissionToolEffect = {
  effect: 'class',
  classOf(args) {
    if (!validName(args.name)) return { refuse: 'service_unreadable' };
    const target = `service:${args.name}`;
    if (args.usd === undefined) return { refuse: 'usd_required' };
    if (typeof args.usd !== 'number' || !Number.isFinite(args.usd) || args.usd < 0) {
      return { refuse: 'usd_unreadable' };
    }
    return { class: 'service_create', target, usd: args.usd };
  },
};

const noMission = (): ToolResult => ({
  ok: false,
  code: 'not_available',
  error: 'not a mission session',
});

export function createRepoCreateTool(deps: CreateDeps): Tool<{ repo?: unknown }> {
  return {
    name: 'repo_create',
    description:
      "Create a new private, empty GitHub repository in the mission's granted organization. `repo` is " +
      '`org/name` and must match the grant. The call is recorded and can be undone (the repo is archived, not deleted).',
    toolset: 'missions',
    maxResultChars: 2_000,
    capabilities: {},
    schema: {
      type: 'object',
      required: ['repo'],
      properties: {
        repo: { type: 'string', description: 'New repository as org/name, e.g. acme/habit-app' },
      },
    },
    async execute(args, ctx) {
      const repo = parseRepo(args.repo);
      if (repo === null) return inputInvalid('repo must be org/name', 'repo');
      const [org, name] = repo.split('/') as [string, string];
      const mission = await deps.resolveMission(ctx);
      if (mission === null) return noMission();
      const token = await tokenOrNull(deps.tokens, mission.missionId, repo);
      if (token === null)
        return { ok: false, code: 'not_available', error: 'no_github_credential' };

      let url: string | null = null;
      let status: number | null = null;
      let unconfirmed = false;
      try {
        const out = await deps.ledger.run(
          {
            missionId: mission.missionId,
            actor: missionActor(mission.missionId),
            ...(mission.goalId !== undefined ? { goalId: mission.goalId } : {}),
            toolName: 'repo_create',
            class: 'repo_create',
            target: `github:${repo}`,
            reversible: true,
            undoRecipe: { kind: 'repo', repo },
            idempotencyKey: `${mission.missionId}:${mission.goalId ?? '-'}:repo_create:github:${repo}`,
          },
          async () => {
            let res: Awaited<ReturnType<typeof github>> = null;
            try {
              res = await github(deps.net, token, 'POST', `/orgs/${org}/repos`, {
                name,
                private: true,
              });
            } catch {
              res = null;
            }
            status = res?.status ?? null;
            if (res !== null && res.status >= 200 && res.status < 300) {
              url = str(res.json, 'html_url') ?? '';
              return { result: { repo, url } };
            }
            // No answer (timeout) or 422 (name exists, or a half-applied create): the repo may exist,
            // so the intent row stays open for `createRepoCreateProbe` at reconcile instead of
            // settling failed (pinned by create.test.ts "a timeout", "a 422").
            if (res === null || res.status === 422) {
              unconfirmed = true;
              throw new Error('repo_create_unconfirmed');
            }
            return { state: 'failed', result: { code: res.status } };
          },
        );
        if (out.status === 'skip') return { ok: true, value: `already created: ${repo}` };
        if (out.status !== 'ran') {
          return { ok: false, code: 'not_available', error: `ledger_${out.status}` };
        }
      } catch {
        // A fixed text: the thrown message (a ledger refusal, a store error) is not for the model.
        return {
          ok: false,
          code: 'execution_failed',
          error: unconfirmed
            ? 'repo_create_unconfirmed: the repo may exist; the action stays open and is checked at reconcile'
            : 'repo_create_not_recorded',
        };
      }
      if (url !== null) return { ok: true, value: `created private repo ${repo}: ${url}` };
      return {
        ok: false,
        code: 'execution_failed',
        error:
          status === 404
            ? 'github returned 404: a personal account is not supported, the owner must be an organization (POST /orgs/{org}/repos)'
            : `github returned ${status}`,
      };
    },
  };
}

/** The `undoPorts.repo_create` runner: archives the repo (PATCH `archived: true`); never deletes. */
export function createRepoCreateUndoPort(deps: {
  tokens: GitHubTokenPort;
  net?: PrNetSeams;
}): (recipe: unknown, action: { missionId: string }) => Promise<CreateUndoResult> {
  return async (recipe, action) => {
    const r = asRecord(recipe);
    const repo = r.kind === 'repo' ? parseRepo(r.repo) : null;
    if (repo === null) return { ok: false, error: 'invalid_recipe' };
    const token = await tokenOrNull(deps.tokens, action.missionId, repo);
    if (token === null) return { ok: false, error: 'no_github_credential' };
    try {
      const res = await github(deps.net, token, 'PATCH', `/repos/${repo}`, { archived: true });
      if (res === null) return { ok: false, error: 'github_unreachable' };
      return res.status >= 200 && res.status < 300
        ? { ok: true, result: { archived: repo } }
        : { ok: false, error: `github returned ${res.status}` };
    } catch {
      return { ok: false, error: 'github_unreachable' };
    }
  };
}

/**
 * The `probes.repo_create` runner for reconcile: `GET /repos/{org}/{repo}`; 200 is `done`, 404 is
 * `failed`, anything else (no credential, no answer, 5xx, an unreadable target) is `unknown`.
 * Limitation: a 200 can be a repo that existed before the call (a 422 "name exists" is probed, not
 * failed), so the action may settle `done` for a repo this mission did not create; undo then archives it.
 * Structurally an `ActionProbe` (mission-runner action-ledger.ts); the wiring passes it in `probes`.
 */
export function createRepoCreateProbe(deps: {
  tokens: GitHubTokenPort;
  net?: PrNetSeams;
}): (action: { missionId: string; target: string }) => Promise<'done' | 'failed' | 'unknown'> {
  return async (action) => {
    const repo = parseRepo(action.target.startsWith('github:') ? action.target.slice(7) : null);
    if (repo === null) return 'unknown';
    try {
      const token = await tokenOrNull(deps.tokens, action.missionId, repo);
      if (token === null) return 'unknown';
      const res = await github(deps.net, token, 'GET', `/repos/${repo}`);
      if (res === null) return 'unknown';
      if (res.status >= 200 && res.status < 300) return 'done';
      return res.status === 404 ? 'failed' : 'unknown';
    } catch {
      return 'unknown';
    }
  };
}

export function createServiceCreateTool(
  deps: ServiceCreateDeps,
): Tool<{ name?: unknown; usd?: unknown }> {
  return {
    name: 'service_create',
    description:
      'Sign up for a named service the grant allows (for example a database). `usd` is the cost you ' +
      'expect to incur; a paid service needs the owner to have named payments with a cap. The call is ' +
      'recorded and can be undone (the service is archived, not deleted).',
    toolset: 'missions',
    maxResultChars: 2_000,
    capabilities: {},
    schema: {
      type: 'object',
      required: ['name'],
      properties: {
        name: {
          type: 'string',
          description: 'Service name as listed in the grant, e.g. postgres-neon',
        },
        usd: { type: 'number', description: 'Expected cost in USD; omit for a free service' },
      },
    },
    async execute(args, ctx) {
      if (!validName(args.name)) return inputInvalid('name must be a plain service name', 'name');
      const name = args.name;
      if (args.usd === undefined) {
        return inputInvalid('usd_required: state the cost in USD (0 for a free service)', 'usd');
      }
      if (typeof args.usd !== 'number' || !Number.isFinite(args.usd) || args.usd < 0) {
        return inputInvalid('usd must be a number, zero or more', 'usd');
      }
      const usd = args.usd;
      // MSN-003 (plan D12): a paid service is an irreversible `payment` (`grantCovers`), so a run that
      // read untrusted content cannot buy one. Pinned by `__tests__/mission-taint.test.ts`.
      if (usd > 0) {
        const tainted = refuseIfTainted();
        if (tainted !== null) return tainted;
      }
      const mission = await deps.resolveMission(ctx);
      if (mission === null) return noMission();
      if (!(await deps.services.available().catch(() => false))) {
        return { ok: false, code: 'not_available', error: 'no_service_provider' };
      }
      // A paid service holds budget BEFORE the intent row, the way deploy.ts does; the ledger settles
      // the linked hold with the action (`MissionActionLedger.settle`).
      let holdId: string | undefined;
      if (usd > 0) {
        if (deps.budget === undefined) {
          return { ok: false, code: 'not_available', error: 'budget_unavailable' };
        }
        try {
          const held = await deps.budget.reserve({
            missionId: mission.missionId,
            actor: missionActor(mission.missionId),
            usd,
            ttlMs: SERVICE_HOLD_TTL_MS,
          });
          if (!held.ok) {
            return { ok: false, code: 'not_available', error: `budget_refused: ${held.code}` };
          }
          holdId = held.reservation.id;
        } catch {
          return { ok: false, code: 'not_available', error: 'budget_unavailable' };
        }
      }
      let answer: ServiceAnswer | null = null;
      try {
        const out = await deps.ledger.run(
          {
            missionId: mission.missionId,
            actor: missionActor(mission.missionId),
            ...(mission.goalId !== undefined ? { goalId: mission.goalId } : {}),
            toolName: 'service_create',
            class: 'service_create',
            target: `service:${name}`,
            reversible: true,
            undoRecipe: { kind: 'service', name },
            ...(holdId !== undefined ? { reservationId: holdId } : {}),
            idempotencyKey: `${mission.missionId}:${mission.goalId ?? '-'}:service_create:service:${name}`,
          },
          async () => {
            if (deps.services.quote !== undefined) {
              let quoted: { usd: number } | null;
              try {
                quoted = await deps.services.quote(name);
              } catch {
                answer = { ok: false, code: 'quote_unavailable' };
                return { state: 'failed', result: { code: 'quote_unavailable' } };
              }
              if (quoted !== null && !(quoted.usd <= usd + 1e-9)) {
                answer = { ok: false, code: 'cost_understated' };
                return {
                  state: 'failed',
                  result: { code: 'cost_understated', quotedUsd: quoted.usd },
                };
              }
            }
            try {
              answer = await deps.services.create(mission.missionId, name);
            } catch {
              answer = { ok: false, code: 'unreachable' };
            }
            return answer.ok
              ? { result: { name }, costUsd: usd }
              : { state: 'failed', result: { code: answer.code } };
          },
        );
        if (out.status === 'skip') return { ok: true, value: `already created: ${name}` };
        if (out.status !== 'ran') {
          return { ok: false, code: 'not_available', error: `ledger_${out.status}` };
        }
      } catch {
        return { ok: false, code: 'execution_failed', error: 'service_create_not_recorded' };
      }
      const done = answer as ServiceAnswer | null;
      if (done?.ok === true) return { ok: true, value: `created service ${name}` };
      return {
        ok: false,
        code: 'execution_failed',
        error: `service provider refused: ${done === null ? 'unknown' : done.code}`,
      };
    },
  };
}

/** The `undoPorts.service_create` runner: archives the service through the port; never deletes. */
export function createServiceCreateUndoPort(deps: {
  services: Pick<ServicePort, 'archive'>;
}): (recipe: unknown, action: { missionId: string }) => Promise<CreateUndoResult> {
  return async (recipe, action) => {
    const r = asRecord(recipe);
    if (r.kind !== 'service' || !validName(r.name)) return { ok: false, error: 'invalid_recipe' };
    try {
      const out = await deps.services.archive(action.missionId, r.name);
      return out.ok ? { ok: true, result: { archived: r.name } } : { ok: false, error: out.code };
    } catch {
      return { ok: false, error: 'service_unreachable' };
    }
  };
}
