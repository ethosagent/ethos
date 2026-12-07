// Shared fake for the Task 3.1 tests. tools-missions may not import mission-runner (ARCHITECTURE.md
// layers), so the ledger is a structural fake; the real ledger's run/undo contract is pinned by
// mission-runner's action-ledger.test.ts.
import type { Tool, VerificationLevel } from '@ethosagent/types';
import {
  createPrMergeTool,
  type MergeLedgerPort,
  type MergeRecordInput,
  type PrMergeDeps,
} from '../merge';
import { ctx, fakeGithub, json } from './fixtures';

export interface MergeRow {
  input: MergeRecordInput;
  state: 'intent' | 'done' | 'failed';
  result?: unknown;
}

/** One row per key; a repeat key is `skip`; the row is an `intent` while the effect runs. */
export function fakeMergeLedger() {
  const rows = new Map<string, MergeRow>();
  let current: MergeRow | null = null;
  const ledger: MergeLedgerPort = {
    async run(input, effect) {
      const key = input.idempotencyKey;
      if (rows.has(key)) return { status: 'skip', action: { id: key } };
      const row: MergeRow = { input, state: 'intent' };
      rows.set(key, row);
      current = row;
      const out = await effect();
      current = null;
      row.state = out.state ?? 'done';
      if (out.result !== undefined) row.result = out.result;
      return { status: 'ran', action: { id: key } };
    },
  };
  return { ledger, rows, stateNow: () => current?.state ?? null };
}

export const TOKEN = 'ghs_SECRETinstallationTOKEN0123456789abcdef';
export const HEAD = 'a'.repeat(40);
export const BASE_SHA = 'c'.repeat(40);
export const ARGS = { repo: 'acme/app', number: 7 };

export interface CheckItem {
  status: string;
  conclusion: string | null;
}
export interface World {
  ci?: 'green' | 'red' | 'pending';
  /** Combined-status contexts (default 1; 0 is "no status signal"). */
  statusTotal?: number;
  pr?: Record<string, unknown>;
  runs?: CheckItem[];
  suites?: CheckItem[];
  merge?: Response;
  /** The `base` the re-read of the PR (just before the PUT) answers with. */
  baseAfter?: Record<string, unknown>;
}

/** A fake GitHub for `pr_merge`: the PR, its status, paginated check runs and suites, the merge PUT. */
export function fakeWorld(w: World) {
  let prReads = 0;
  const page = (items: CheckItem[], key: string, url: URL): Response => {
    const n = Number(url.searchParams.get('page') ?? '1');
    const per = Number(url.searchParams.get('per_page') ?? '30');
    return json(200, { total_count: items.length, [key]: items.slice((n - 1) * per, n * per) });
  };
  return (c: { url: string; method: string }): Response => {
    const url = new URL(c.url);
    const path = url.pathname;
    if (c.method === 'GET' && path === '/repos/acme/app/pulls/7') {
      prReads += 1;
      return json(200, {
        state: 'open',
        merged: false,
        draft: false,
        mergeable_state: 'clean',
        head: { sha: HEAD },
        base: prReads > 1 && w.baseAfter ? w.baseAfter : { ref: 'main', sha: BASE_SHA },
        ...w.pr,
      });
    }
    if (c.method === 'GET' && path === `/repos/acme/app/commits/${HEAD}/status`) {
      const state = w.ci === 'red' ? 'failure' : w.ci === 'pending' ? 'pending' : 'success';
      return json(200, { state, total_count: w.statusTotal ?? 1 });
    }
    if (c.method === 'GET' && path === `/repos/acme/app/commits/${HEAD}/check-runs`) {
      return page(w.runs ?? [], 'check_runs', url);
    }
    if (c.method === 'GET' && path === `/repos/acme/app/commits/${HEAD}/check-suites`) {
      return page(w.suites ?? [], 'check_suites', url);
    }
    if (c.method === 'PUT' && path === '/repos/acme/app/pulls/7/merge') {
      return w.merge ?? json(200, { merged: true, sha: 'b'.repeat(40) });
    }
    return json(404, {});
  };
}

export function prMergeSetup(
  w: World = {},
  over: Partial<PrMergeDeps> = {},
  level = 2,
  verification: VerificationLevel | null = 'verified',
  verifiedSha: string | null = HEAD,
) {
  const l = fakeMergeLedger();
  const gh = fakeGithub(fakeWorld(w));
  const tool = createPrMergeTool({
    ledger: l.ledger,
    tokens: { tokenFor: async () => TOKEN },
    resolveMission: () => ({ missionId: 'm1', goalId: 'g1' }),
    levelOf: async () => level,
    verificationOf: async () =>
      verification === null
        ? null
        : { level: verification, ...(verifiedSha !== null ? { sha: verifiedSha } : {}) },
    ownPr: async () => true,
    net: gh.net,
    ...over,
  }) as Tool;
  const merges = () => gh.calls.filter((c) => c.method === 'PUT');
  return { tool, merges, ...l, ...gh };
}
export const runTool = (tool: Tool, args: unknown = ARGS) => tool.execute(args, ctx());
