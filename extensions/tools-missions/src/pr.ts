import { safeFetch } from '@ethosagent/safety-network';
import type { MissionActor, MissionToolEffect, Tool, ToolContext } from '@ethosagent/types';
import { isPlainBranchName, type MissionCallRef } from './git';
import { asRecord, inputInvalid, missionActor } from './shared';

/**
 * `pr_open`: open a pull request on the mission's granted GitHub repo (plan Task 2.5, level 1).
 *
 * Guarantees and their enforcers:
 * - "A PR is opened only on a granted repo": the call is judged BEFORE it runs by the grant gate,
 *   `grantCovers` -> `githubCovers` (extensions/mission-runner/src/act/grant-gate.ts) over this
 *   tool's `PR_OPEN_META`. Pinned here by "PR_OPEN_META names the class and the repo target"; the gate
 *   itself by mission-runner's grant-gate tests. `repo` is also charset-checked here, so no path
 *   segment (`..`) reaches the URL even if the gate were absent ("refuses a malformed repo").
 * - "Recorded before it happens, settled after": `ledger.run` records the intent row, runs the
 *   request, then settles (`MissionActionLedger.run`); pinned by "records intent, opens the PR".
 * - "The credential is per mission, per repo, short-lived, and never kept": the token comes from
 *   `GitHubTokenPort.tokenFor(missionId, repo)` on every call, goes only into the `Authorization`
 *   header, and is in no ledger target, recipe or result and no text the model sees: a GitHub error
 *   body is never echoed, only the status ("a non-2xx settles failed", `mission-secrets.test.ts`).
 *   The ledger's `secret_in_action` redaction refuses a secret in the target or recipe as a second
 *   guard (action-ledger.test.ts).
 * - "No credential, nothing recorded": `no_github_credential` is answered before `ledger.run`
 *   ("no token: no_github_credential, nothing recorded").
 * - "The request cannot reach another host": the one URL is `https://api.github.com/...`, sent through
 *   `safeFetch` with the allow list `api.github.com` (scheme, private-network and redirect checks).
 * - "Undo closes the PR": `createPrOpenUndoPort` PATCHes `state: closed` ("closes the PR").
 * Limitation: the recipe cannot hold the PR number (the intent is recorded before the PR exists), so
 * the undo reads it from the settled result and otherwise finds the open PR by head branch.
 * Limitation: production binding of `GitHubTokenPort` is not done (plan H1); until then the tool answers
 * `no_github_credential`.
 */

export interface GitHubTokenPort {
  /** A short-lived token scoped to `repo` (`org/name`) for `missionId`, or `null` when none is available. */
  tokenFor(missionId: string, repo: string): Promise<string | null>;
}

export interface PrOpenRecipe {
  repo: string;
  head: string;
  base: string;
}

export interface PrOpenRecordInput {
  missionId: string;
  actor: MissionActor;
  goalId?: string;
  toolName: 'pr_open';
  class: 'pr_open';
  target: string;
  reversible: true;
  undoRecipe: PrOpenRecipe;
  idempotencyKey: string;
}

/** The slice of `MissionActionLedger` this tool uses; the real ledger satisfies it structurally. */
export interface PrLedgerPort {
  run(
    input: PrOpenRecordInput,
    effect: () => Promise<{ state?: 'done' | 'failed'; result?: unknown }>,
  ): Promise<{ status: string; action: { id: string } }>;
}

/** Test seams passed to `safeFetch`; production leaves both unset and gets the pinned default. */
export interface PrNetSeams {
  fetchImpl?: typeof fetch;
  resolveHost?: (hostname: string) => Promise<string[]>;
}

export interface PrDeps {
  ledger: PrLedgerPort;
  tokens: GitHubTokenPort;
  resolveMission(ctx: ToolContext): MissionCallRef | null | Promise<MissionCallRef | null>;
  net?: PrNetSeams;
}

const API = 'https://api.github.com';
const SEG = /^[A-Za-z0-9._-]+$/;
const policy = { allow: ['api.github.com'] };

/** `org/name` when both segments are plain (no `.` or `..`), else `null`. */
export function parseRepo(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const parts = raw.split('/');
  if (parts.length !== 2) return null;
  const [org, name] = parts as [string, string];
  const ok = (s: string) =>
    s.length > 0 && s.length <= 100 && SEG.test(s) && s !== '.' && s !== '..';
  return ok(org) && ok(name) ? raw : null;
}

/** The grant-gate declaration: class `pr_open`, target `github:<org>/<repo>`. Merged by Task 2.5c. */
export const PR_OPEN_META: MissionToolEffect = {
  effect: 'class',
  classOf(args) {
    const repo = parseRepo(args.repo);
    return repo === null
      ? { refuse: 'repo_unreadable' }
      : { class: 'pr_open', target: `github:${repo}` };
  },
};

/** The grant-gate declaration of `pr_merge` (level 2): class `pr_merge`, target `github:<org>/<repo>`. */
export const PR_MERGE_META: MissionToolEffect = {
  effect: 'class',
  classOf(args) {
    const repo = parseRepo(args.repo);
    return repo === null
      ? { refuse: 'repo_unreadable' }
      : { class: 'pr_merge', target: `github:${repo}` };
  },
};

/** The one GitHub request path (`safeFetch`, allow list `api.github.com`); `pr_merge` (merge.ts) reuses it. */
export async function github(
  net: PrNetSeams | undefined,
  token: string,
  method: 'GET' | 'POST' | 'PATCH' | 'PUT',
  path: string,
  body?: unknown,
): Promise<{ status: number; json: unknown } | null> {
  const res = await safeFetch(`${API}${path}`, {
    policy,
    ...(net?.fetchImpl ? { fetchImpl: net.fetchImpl } : {}),
    ...(net?.resolveHost ? { resolveHost: net.resolveHost } : {}),
    init: {
      method,
      headers: {
        authorization: `Bearer ${token}`,
        accept: 'application/vnd.github+json',
        'x-github-api-version': '2022-11-28',
        'user-agent': 'ethos-missions',
        ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    },
  });
  if (!res.ok) return null;
  let json: unknown = null;
  try {
    json = await res.response.json();
  } catch {
    json = null;
  }
  return { status: res.response.status, json };
}

export const num = (v: unknown, key: string): number | null => {
  const n = asRecord(v)[key];
  return typeof n === 'number' && Number.isInteger(n) && n > 0 ? n : null;
};
export const str = (v: unknown, key: string): string | null => {
  const s = asRecord(v)[key];
  return typeof s === 'string' ? s : null;
};

export async function tokenOrNull(tokens: GitHubTokenPort, missionId: string, repo: string) {
  try {
    const t = await tokens.tokenFor(missionId, repo);
    return typeof t === 'string' && t.length > 0 ? t : null;
  } catch {
    // A fixed refusal: the thrown message (a vault or API error) may carry the secret.
    return null;
  }
}

type PrArgs = { repo?: unknown; head?: unknown; base?: unknown; title?: unknown; body?: unknown };

export function createPrOpenTool(deps: PrDeps): Tool<PrArgs> {
  return {
    name: 'pr_open',
    description:
      "Open a pull request on the mission's granted GitHub repository. `repo` is `org/name`; `head` is the " +
      'branch you pushed and `base` the branch to merge into. The call is recorded and can be undone (the PR is closed).',
    toolset: 'missions',
    maxResultChars: 2_000,
    capabilities: {},
    schema: {
      type: 'object',
      required: ['repo', 'head', 'base', 'title', 'body'],
      properties: {
        repo: { type: 'string', description: 'GitHub repository as org/name, e.g. acme/app' },
        head: { type: 'string', description: 'Branch with the changes, e.g. feat/login' },
        base: { type: 'string', description: 'Branch to merge into, e.g. main' },
        title: { type: 'string', description: 'Pull request title' },
        body: { type: 'string', description: 'Pull request description' },
      },
    },
    async execute(args, ctx) {
      const repo = parseRepo(args.repo);
      if (repo === null) return inputInvalid('repo must be org/name', 'repo');
      if (!isPlainBranchName(args.head)) return inputInvalid('invalid_branch', 'head');
      if (!isPlainBranchName(args.base)) return inputInvalid('invalid_branch', 'base');
      const { head, base } = args;
      if (typeof args.title !== 'string' || args.title.length === 0 || args.title.length > 256)
        return inputInvalid('title must be 1 to 256 characters', 'title');
      if (typeof args.body !== 'string' || args.body.length > 20_000)
        return inputInvalid('body must be text up to 20000 characters', 'body');
      const { title, body } = args;

      const mission = await deps.resolveMission(ctx);
      if (mission === null)
        return { ok: false, code: 'not_available', error: 'not a mission session' };
      const token = await tokenOrNull(deps.tokens, mission.missionId, repo);
      if (token === null)
        return { ok: false, code: 'not_available', error: 'no_github_credential' };

      let outcome: { number: number; url: string } | { status: number | null } | null = null;
      try {
        const out = await deps.ledger.run(
          {
            missionId: mission.missionId,
            actor: missionActor(mission.missionId),
            ...(mission.goalId !== undefined ? { goalId: mission.goalId } : {}),
            toolName: 'pr_open',
            class: 'pr_open',
            target: `github:${repo}`,
            reversible: true,
            undoRecipe: { repo, head, base },
            idempotencyKey: `${mission.missionId}:${mission.goalId ?? '-'}:pr_open:github:${repo}#${head}->${base}`,
          },
          async () => {
            let res: Awaited<ReturnType<typeof github>> = null;
            try {
              res = await github(deps.net, token, 'POST', `/repos/${repo}/pulls`, {
                title,
                head,
                base,
                body,
              });
            } catch {
              res = null;
            }
            const number = res === null ? null : num(res.json, 'number');
            if (res !== null && res.status >= 200 && res.status < 300 && number !== null) {
              const url = str(res.json, 'html_url') ?? '';
              outcome = { number, url };
              return { result: { number, url, repo } };
            }
            outcome = { status: res?.status ?? null };
            return { state: 'failed', result: { code: res === null ? 'unreachable' : res.status } };
          },
        );
        if (out.status === 'skip') {
          return { ok: true, value: `already opened: ${head} -> ${base} on ${repo}` };
        }
        if (out.status !== 'ran') {
          return { ok: false, code: 'not_available', error: `ledger_${out.status}` };
        }
      } catch {
        // A fixed text: the thrown message (a ledger refusal, a store error) is not for the model.
        return { ok: false, code: 'execution_failed', error: 'pr_open_not_recorded' };
      }
      const done = outcome as { number: number; url: string } | { status: number | null } | null;
      if (done !== null && 'number' in done) {
        return { ok: true, value: `opened PR #${done.number} on ${repo}: ${done.url}` };
      }
      const status = done?.status ?? null;
      return {
        ok: false,
        code: 'execution_failed',
        error: status === null ? 'github_unreachable' : `github returned ${status}`,
      };
    },
  };
}

export type PrUndoResult = { ok: true; result?: unknown } | { ok: false; error: string };

export interface PrUndoDeps {
  tokens: GitHubTokenPort;
  net?: PrNetSeams;
}

/**
 * The `undoPorts.pr_open` runner (wiring passes it to `MissionActionLedger`): closes the PR. The
 * recipe is parsed JSON from the store, so it is re-validated; the number comes from the settled
 * result, else the open PR with this head branch. Asks the token port for the action's own mission
 * and repo. Pinned by pr-open.test.ts "pr_open undo port".
 */
export function createPrOpenUndoPort(
  deps: PrUndoDeps,
): (
  recipe: unknown,
  action: { missionId: string; resultJson: string | null },
) => Promise<PrUndoResult> {
  return async (recipe, action) => {
    const r = asRecord(recipe);
    const repo = parseRepo(r.repo);
    if (repo === null || !isPlainBranchName(r.head) || !isPlainBranchName(r.base)) {
      return { ok: false, error: 'invalid_recipe' };
    }
    const token = await tokenOrNull(deps.tokens, action.missionId, repo);
    if (token === null) return { ok: false, error: 'no_github_credential' };
    try {
      let number: number | null = null;
      if (action.resultJson !== null) {
        try {
          number = num(JSON.parse(action.resultJson) as unknown, 'number');
        } catch {
          number = null;
        }
      }
      if (number === null) {
        const org = repo.split('/')[0] as string;
        const q = `state=open&head=${encodeURIComponent(`${org}:${r.head}`)}&per_page=2`;
        const found = await github(deps.net, token, 'GET', `/repos/${repo}/pulls?${q}`);
        const first = Array.isArray(found?.json) ? (found.json[0] as unknown) : null;
        number = num(first, 'number');
        if (number === null) return { ok: false, error: 'pr_not_found' };
      }
      const res = await github(deps.net, token, 'PATCH', `/repos/${repo}/pulls/${number}`, {
        state: 'closed',
      });
      if (res === null) return { ok: false, error: 'github_unreachable' };
      return res.status >= 200 && res.status < 300
        ? { ok: true, result: { closed: number } }
        : { ok: false, error: `github returned ${res.status}` };
    } catch {
      return { ok: false, error: 'github_unreachable' };
    }
  };
}
