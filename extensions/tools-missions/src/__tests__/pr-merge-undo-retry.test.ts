// Security review L5: a `pr_merge` undo whose revert POST times out may still have created the revert
// PR, so a retry must find and reuse it instead of opening a second. Enforcer: `createPrMergeUndoPort`
// (merge.ts): it looks for an open revert PR of the merged PR before it POSTs and after a POST that
// got no answer.
import { describe, expect, it } from 'vitest';
import { createPrMergeUndoPort } from '../merge';
import { fakeGithub, json } from './fixtures';

const HEAD = 'a'.repeat(40);
const RECIPE = { op: 'revert_pr', repo: 'acme/app', number: 7, headSha: HEAD, base: 'main' };
const tokens = { tokenFor: async () => 'tok' };

/** GitHub as far as the undo sees it: PR 7 is merged; `revertPullRequest` creates a revert PR. */
function world(opts: { timeouts: number }) {
  const reverts: Array<{ html_url: string; title: string; head: { ref: string } }> = [];
  let timeoutsLeft = opts.timeouts;
  const gh = fakeGithub((c) => {
    const path = new URL(c.url).pathname + new URL(c.url).search;
    if (c.method === 'GET' && path === '/repos/acme/app/pulls/7') {
      return json(200, {
        node_id: 'PR_node7',
        merged: true,
        title: 'Add retries',
        head: { sha: HEAD, ref: 'feat/x' },
      });
    }
    if (c.method === 'GET' && path.startsWith('/repos/acme/app/pulls?')) {
      return json(200, reverts);
    }
    if (c.method === 'POST' && path === '/graphql') {
      const n = reverts.length + 1;
      reverts.push({
        html_url: `https://github.com/acme/app/pull/${100 + n}`,
        title: 'Revert "Add retries"',
        head: { ref: 'revert-7-feat/x' },
      });
      if (timeoutsLeft > 0) {
        timeoutsLeft--;
        throw new Error('socket timeout'); // created on GitHub, but no answer reached us
      }
      return json(200, {
        data: { revertPullRequest: { revertPullRequest: { url: reverts[n - 1]?.html_url } } },
      });
    }
    return json(404, {});
  });
  return { gh, reverts };
}

describe('pr_merge undo retry', () => {
  it('a timed-out revert POST then a retry leaves exactly one revert PR', async () => {
    const w = world({ timeouts: 1 });
    const undo = createPrMergeUndoPort({ tokens, net: w.gh.net });
    const first = await undo(RECIPE, { missionId: 'm1' });
    const second = await undo(RECIPE, { missionId: 'm1' });
    expect(w.reverts).toHaveLength(1);
    // Whichever call noticed it, the PR that exists is the one reported.
    const outcomes = [first, second];
    expect(outcomes.some((o) => o.ok && JSON.stringify(o).includes('/pull/101'))).toBe(true);
    expect(w.gh.calls.filter((c) => c.method === 'POST')).toHaveLength(1);
  });

  it('opens one revert PR when nothing timed out, and reuses it on a second undo', async () => {
    const w = world({ timeouts: 0 });
    const undo = createPrMergeUndoPort({ tokens, net: w.gh.net });
    expect(await undo(RECIPE, { missionId: 'm1' })).toMatchObject({
      ok: true,
      result: { revertPr: 'https://github.com/acme/app/pull/101' },
    });
    expect(await undo(RECIPE, { missionId: 'm1' })).toMatchObject({
      ok: true,
      result: { revertPr: 'https://github.com/acme/app/pull/101' },
    });
    expect(w.reverts).toHaveLength(1);
  });
});
