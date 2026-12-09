// Security review L5 + review 2 M1: a `pr_merge` undo whose revert POST times out may still have
// created the revert PR, so the undo looks for it once, and ONLY accepts a PR that is provably its own:
// head in the same repo, opened by the token's own login (GET /user), on the merged PR's base, created
// at or after the undo started. A fork PR, another author's PR, an older PR or another base is never
// reused, and an open PR is never reused BEFORE the POST. Enforcer: `createPrMergeUndoPort` /
// `lostRevertOf` (merge.ts).
import { describe, expect, it } from 'vitest';
import { createPrMergeUndoPort } from '../merge';
import { fakeGithub, json } from './fixtures';

const HEAD = 'a'.repeat(40);
const RECIPE = { op: 'revert_pr', repo: 'acme/app', number: 7, headSha: HEAD, base: 'main' };
const tokens = { tokenFor: async () => 'tok' };
const HOUR = 3_600_000;

interface Candidate {
  html_url: string;
  title: string;
  created_at: string;
  head: { ref: string; repo: { full_name: string } | null };
  base: { ref: string };
  user: { login: string };
}

const revertPr = (n: number, over: Partial<Candidate> = {}): Candidate => ({
  html_url: `https://github.com/acme/app/pull/${n}`,
  title: 'Revert "Add retries"',
  created_at: new Date().toISOString(),
  head: { ref: 'revert-7-feat/x', repo: { full_name: 'acme/app' } },
  base: { ref: 'main' },
  user: { login: 'ethos-bot' },
  ...over,
});

/** GitHub as far as the undo sees it: PR 7 is merged; `revertPullRequest` creates our revert PR. */
function world(
  opts: { timeouts?: number; open?: Candidate[]; login?: number; made?: Partial<Candidate> } = {},
) {
  const open: Candidate[] = [...(opts.open ?? [])];
  let timeoutsLeft = opts.timeouts ?? 0;
  const gh = fakeGithub((c) => {
    const path = new URL(c.url).pathname + new URL(c.url).search;
    if (c.method === 'GET' && path === '/user') {
      return opts.login === 403 ? json(403, {}) : json(200, { login: 'ethos-bot' });
    }
    if (c.method === 'GET' && path === '/repos/acme/app/pulls/7') {
      return json(200, {
        node_id: 'PR_node7',
        merged: true,
        title: 'Add retries',
        head: { sha: HEAD, ref: 'feat/x' },
        base: { ref: 'main' },
      });
    }
    if (c.method === 'GET' && path.startsWith('/repos/acme/app/pulls?')) return json(200, open);
    if (c.method === 'POST' && path === '/graphql') {
      const made = revertPr(200 + open.length, opts.made);
      open.push(made);
      if (timeoutsLeft > 0) {
        timeoutsLeft--;
        throw new Error('socket timeout'); // created on GitHub, but no answer reached us
      }
      return json(200, {
        data: { revertPullRequest: { revertPullRequest: { url: made.html_url } } },
      });
    }
    return json(404, {});
  });
  return { gh, open };
}

const posts = (w: ReturnType<typeof world>) => w.gh.calls.filter((c) => c.method === 'POST');

describe('pr_merge undo: the lost-answer probe reuses only our own revert PR', () => {
  it('a timed-out POST: the PR it created is found and reported, exactly one exists', async () => {
    const w = world({ timeouts: 1 });
    const undo = createPrMergeUndoPort({ tokens, net: w.gh.net });
    expect(await undo(RECIPE, { missionId: 'm1' })).toMatchObject({
      ok: true,
      result: { revertPr: 'https://github.com/acme/app/pull/200', reused: true },
    });
    expect(w.open).toHaveLength(1);
    expect(posts(w)).toHaveLength(1);
  });

  it('opens one revert PR when nothing timed out and reports the answered url', async () => {
    const w = world();
    const undo = createPrMergeUndoPort({ tokens, net: w.gh.net });
    expect(await undo(RECIPE, { missionId: 'm1' })).toEqual({
      ok: true,
      result: { revertPr: 'https://github.com/acme/app/pull/200' },
    });
    expect(w.gh.calls.some((c) => c.url.endsWith('/user'))).toBe(false);
  });

  it.each([
    ['a fork PR', { head: { ref: 'revert-7-evil', repo: { full_name: 'mallory/app' } } }],
    ['a PR whose fork was deleted', { head: { ref: 'revert-7-evil', repo: null } }],
    ['another author', { user: { login: 'mallory' } }],
    ['an earlier PR', { created_at: new Date(Date.now() - HOUR).toISOString() }],
    ['another base', { base: { ref: 'release' } }],
  ] as const)('%s is NOT reused after a lost answer', async (_n, over) => {
    // The impostor is open (and listed FIRST) before the undo; the lost POST then creates our own PR.
    // The probe must report ours (201), never the impostor's (99).
    const w = world({ timeouts: 1, open: [revertPr(99, over as Partial<Candidate>)] });
    const undo = createPrMergeUndoPort({ tokens, net: w.gh.net });
    expect(await undo(RECIPE, { missionId: 'm1' })).toMatchObject({
      ok: true,
      result: { revertPr: 'https://github.com/acme/app/pull/201', reused: true },
    });
    expect(posts(w)).toHaveLength(1);
  });

  it('an open impostor named revert-7-* is never reused before the POST either', async () => {
    const w = world({
      open: [revertPr(99, { head: { ref: 'revert-7-x', repo: { full_name: 'mallory/app' } } })],
    });
    const undo = createPrMergeUndoPort({ tokens, net: w.gh.net });
    expect(await undo(RECIPE, { missionId: 'm1' })).toMatchObject({
      ok: true,
      result: { revertPr: 'https://github.com/acme/app/pull/201' },
    });
    expect(posts(w)).toHaveLength(1);
  });

  it('two candidates that both look ours: ambiguous, so nothing is reused (fails closed)', async () => {
    const w = world({ timeouts: 1, open: [revertPr(99)] });
    const undo = createPrMergeUndoPort({ tokens, net: w.gh.net });
    expect(await undo(RECIPE, { missionId: 'm1' })).toEqual({
      ok: false,
      error: 'github_unreachable',
    });
  });

  it.each([
    ['the head ref only', { title: 'Something else' }],
    ['the title only', { head: { ref: 'other/branch', repo: { full_name: 'acme/app' } } }],
  ] as const)('a PR matching %s is NOT reused (both must match)', async (_n, made) => {
    const w = world({ timeouts: 1, made: made as Partial<Candidate> });
    const undo = createPrMergeUndoPort({ tokens, net: w.gh.net });
    expect(await undo(RECIPE, { missionId: 'm1' })).toEqual({
      ok: false,
      error: 'github_unreachable',
    });
  });

  it('cannot read the token login (GET /user refused): no reuse, fails closed as unreachable', async () => {
    const w = world({ timeouts: 1, login: 403 });
    const undo = createPrMergeUndoPort({ tokens, net: w.gh.net });
    expect(await undo(RECIPE, { missionId: 'm1' })).toEqual({
      ok: false,
      error: 'github_unreachable',
    });
  });
});
