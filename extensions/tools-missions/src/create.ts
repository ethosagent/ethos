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

/**
 * `repo_create` and `service_create`: the level-4 creates (plan Task 5.2, D7).
 *
 * Guarantees and their enforcers:
 * - "A repo is created only when the grant says `github.create: true` and names the repo": judged
 *   BEFORE the call by the grant gate, `grantCovers` -> `githubCovers(.., create = true)`
 *   (extensions/mission-runner/src/act/grant-gate.ts) over `REPO_CREATE_META`. Pinned by
 *   packages/wiring `mission-l4-create.test.ts` "is allowed only with grant.github.create: true".
 *   Level 4 itself is `LEVEL_ACTION_CLASSES` (same file); the real cap `MAX_AVAILABLE_LEVEL` is 1.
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
 * Limitation: the repo is always private and empty; nothing here pushes to it.
 * Limitation: production binds neither port yet: the token port answers `no_github_credential`
 * (plan H1) and the service port answers `no_service_provider` (`UNBOUND_SERVICES`, wiring).
 * Limitation: the service cost is the caller's estimate (`usd`); this tool cannot see what the
 * provider bills.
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
}

export interface CreateDeps {
  ledger: CreateLedgerPort;
  tokens: GitHubTokenPort;
  resolveMission(ctx: ToolContext): MissionCallRef | null | Promise<MissionCallRef | null>;
  net?: PrNetSeams;
}

export interface ServiceCreateDeps {
  ledger: CreateLedgerPort;
  services: ServicePort;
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
    if (args.usd === undefined) return { class: 'service_create', target };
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
            return { state: 'failed', result: { code: res === null ? 'unreachable' : res.status } };
          },
        );
        if (out.status === 'skip') return { ok: true, value: `already created: ${repo}` };
        if (out.status !== 'ran') {
          return { ok: false, code: 'not_available', error: `ledger_${out.status}` };
        }
      } catch {
        // A fixed text: the thrown message (a ledger refusal, a store error) is not for the model.
        return { ok: false, code: 'execution_failed', error: 'repo_create_not_recorded' };
      }
      if (url !== null) return { ok: true, value: `created private repo ${repo}: ${url}` };
      return {
        ok: false,
        code: 'execution_failed',
        error: status === null ? 'github_unreachable' : `github returned ${status}`,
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
      let usd: number | undefined;
      if (args.usd !== undefined) {
        if (typeof args.usd !== 'number' || !Number.isFinite(args.usd) || args.usd < 0) {
          return inputInvalid('usd must be a number, zero or more', 'usd');
        }
        usd = args.usd;
      }
      const mission = await deps.resolveMission(ctx);
      if (mission === null) return noMission();
      if (!(await deps.services.available().catch(() => false))) {
        return { ok: false, code: 'not_available', error: 'no_service_provider' };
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
            idempotencyKey: `${mission.missionId}:${mission.goalId ?? '-'}:service_create:service:${name}`,
          },
          async () => {
            try {
              answer = await deps.services.create(mission.missionId, name);
            } catch {
              answer = { ok: false, code: 'unreachable' };
            }
            return answer.ok
              ? { result: { name }, ...(usd !== undefined ? { costUsd: usd } : {}) }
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
