// Task 3.1: `pr_merge`. The GitHub API is a fake fetch injected into `safeFetch`, so the requests that
// would leave the box are inspected. The level, the verifier level and the PR ownership come from
// ports (the real ones are bound by wiring); the grant gate's own L1 refusal is pinned by
// mission-runner's merge-gate.test.ts. The CI, base and ownership gates are in pr-merge-gates.test.ts.
import { describe, expect, it } from 'vitest';
import { PR_MERGE_META } from '../pr';
import { fakeGithub, json } from './fixtures';
import {
  ARGS,
  fakeWorld,
  HEAD,
  runTool as run,
  prMergeSetup as setup,
  TOKEN,
} from './merge-fixtures';

describe('pr_merge', () => {
  it('merges a verified goal with green CI: intent first, pinned to the head sha, settles done', async () => {
    let seen: string | null = null;
    const base = fakeWorld({});
    const holder: { s?: ReturnType<typeof setup> } = {};
    const wrapped = fakeGithub((c) => {
      if (c.method === 'PUT') seen = holder.s?.stateNow() ?? null;
      return base(c);
    });
    const s = setup({}, { net: wrapped.net });
    holder.s = s;
    const r = await run(s.tool);
    expect(r).toMatchObject({ ok: true });
    expect(r.ok && r.value).toContain('#7');
    expect(seen).toBe('intent');
    const put = wrapped.calls.find((c) => c.method === 'PUT');
    expect(put?.body).toMatchObject({ sha: HEAD, merge_method: 'merge' });
    expect(put?.headers.authorization).toBe(`Bearer ${TOKEN}`);
    const row = [...s.rows.values()][0];
    expect(row).toMatchObject({ state: 'done' });
    expect(row?.input).toMatchObject({
      toolName: 'pr_merge',
      class: 'pr_merge',
      target: 'github:acme/app',
      reversible: true,
    });
  });

  it('records a revert recipe in the ledger, before the merge, with no secret in it', async () => {
    const s = setup();
    await run(s.tool);
    const row = [...s.rows.values()][0];
    expect(row?.input.undoRecipe).toEqual({
      op: 'revert_pr',
      repo: 'acme/app',
      number: 7,
      headSha: HEAD,
      base: 'main',
    });
    expect(JSON.stringify(row)).not.toContain(TOKEN);
  });

  it.each([null, 'unverified', 'verified_host', 'human', 'legacy'] as const)(
    'refuses a goal whose verification is %s, nothing recorded, no merge',
    async (v) => {
      const s = setup({}, {}, 2, v);
      const r = await run(s.tool);
      expect(r).toMatchObject({ ok: false, error: expect.stringContaining('not_verified') });
      expect(s.rows.size).toBe(0);
      expect(s.merges()).toHaveLength(0);
    },
  );

  it.each(['red', 'pending'] as const)('refuses when CI is %s, nothing recorded', async (ci) => {
    const s = setup({ ci });
    const r = await run(s.tool);
    expect(r).toMatchObject({ ok: false, error: expect.stringContaining('ci_not_green') });
    expect(s.rows.size).toBe(0);
    expect(s.merges()).toHaveLength(0);
  });

  it('refuses a PR that has no CI signal at all', async () => {
    const gh = fakeGithub((c) =>
      c.url.endsWith('/status')
        ? json(200, { state: 'pending', total_count: 0 })
        : fakeWorld({})(c),
    );
    const t = setup({}, { net: gh.net });
    expect(await run(t.tool)).toMatchObject({ ok: false });
    expect(gh.calls.some((c) => c.method === 'PUT')).toBe(false);
    expect(t.rows.size).toBe(0);
  });

  it('is refused at level 1: no request, nothing recorded', async () => {
    const s = setup({}, {}, 1);
    const r = await run(s.tool);
    expect(r).toMatchObject({ ok: false, error: expect.stringContaining('above_level') });
    expect(s.calls).toHaveLength(0);
    expect(s.rows.size).toBe(0);
  });

  it('refuses without a goal, a credential, a mission, or a closed or draft PR', async () => {
    expect(
      await run(setup({}, { resolveMission: () => ({ missionId: 'm1' }) }).tool),
    ).toMatchObject({ ok: false, error: expect.stringContaining('not_verified') });
    expect(await run(setup({}, { tokens: { tokenFor: async () => null } }).tool)).toMatchObject({
      ok: false,
      error: 'no_github_credential',
    });
    expect(await run(setup({}, { resolveMission: () => null }).tool)).toMatchObject({
      ok: false,
      error: 'not a mission session',
    });
    expect(await run(setup({ pr: { state: 'closed' } }).tool)).toMatchObject({
      ok: false,
      error: expect.stringContaining('pr_not_open'),
    });
    expect(await run(setup({ pr: { draft: true } }).tool)).toMatchObject({
      ok: false,
      error: expect.stringContaining('pr_draft'),
    });
  });

  it('refuses a malformed repo or number', async () => {
    const s = setup();
    expect(await run(s.tool, { repo: '../x', number: 7 })).toMatchObject({ code: 'input_invalid' });
    expect(await run(s.tool, { repo: 'acme/app', number: '7' })).toMatchObject({
      code: 'input_invalid',
    });
    expect(await run(s.tool, { repo: 'acme/app', number: 0 })).toMatchObject({
      code: 'input_invalid',
    });
    expect(s.calls).toHaveLength(0);
  });

  it('settles failed when GitHub refuses the merge, and never echoes the body', async () => {
    const s = setup({ merge: json(405, { message: `not mergeable ${TOKEN}` }) });
    const r = await run(s.tool);
    expect(r).toMatchObject({ ok: false, error: 'github returned 405' });
    expect([...s.rows.values()][0]?.state).toBe('failed');
  });

  it('a repeat call for the same PR head is a skip, not a second merge', async () => {
    const s = setup();
    await run(s.tool);
    const again = await run(s.tool);
    expect(again.ok && again.value).toContain('already merged');
    expect(s.merges()).toHaveLength(1);
  });

  it('PR_MERGE_META names the class and the repo target, and refuses an unreadable repo', () => {
    if (PR_MERGE_META.effect !== 'class') throw new Error('expected a class effect');
    expect(PR_MERGE_META.classOf(ARGS)).toEqual({ class: 'pr_merge', target: 'github:acme/app' });
    expect(PR_MERGE_META.classOf({ repo: '../x' })).toEqual({ refuse: 'repo_unreadable' });
    expect(PR_MERGE_META.classOf({})).toEqual({ refuse: 'repo_unreadable' });
  });
});
