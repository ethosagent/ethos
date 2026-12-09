// Task 2.5b: `pr_open`. The GitHub API is a fake fetch injected into `safeFetch` (the same
// `fetchImpl` seam the safe-fetch tests use), so the request that would leave the box is inspected.
import type { Tool } from '@ethosagent/types';
import { describe, expect, it } from 'vitest';
import { createPrOpenTool, createPrOpenUndoPort, PR_OPEN_META, type PrDeps } from '../pr';
import { ctx, fakeGithub, fakePrLedger, json } from './fixtures';

const TOKEN = 'ghs_SECRETinstallationTOKEN0123456789abcdef';
const ARGS = {
  repo: 'acme/app',
  head: 'feat/login',
  base: 'main',
  title: 'Add login',
  body: 'Adds the login page.',
};

function setup(
  answer: Parameters<typeof fakeGithub>[0] = () =>
    json(201, { number: 7, html_url: 'https://github.com/acme/app/pull/7' }),
  over: Partial<PrDeps> = {},
) {
  const l = fakePrLedger();
  const gh = fakeGithub(answer);
  const asked: Array<[string, string]> = [];
  const tool = createPrOpenTool({
    ledger: l.ledger,
    tokens: {
      async tokenFor(missionId, repo) {
        asked.push([missionId, repo]);
        return TOKEN;
      },
    },
    resolveMission: () => ({ missionId: 'm1', goalId: 'g1' }),
    net: gh.net,
    ...over,
  }) as Tool;
  return { tool, asked, ...l, ...gh };
}
const run = (tool: Tool, args: unknown = ARGS) => tool.execute(args, ctx());

describe('pr_open', () => {
  it('records intent, opens the PR via safeFetch with a token scoped to the granted repo, settles done', async () => {
    let seen: string | null = null;
    let s!: ReturnType<typeof setup>;
    s = setup((c) => {
      seen = s.stateNow();
      return c.method === 'POST'
        ? json(201, { number: 7, html_url: 'https://github.com/acme/app/pull/7' })
        : json(500, {});
    });
    const r = await run(s.tool);
    expect(r).toMatchObject({ ok: true });
    expect(r.ok && r.value).toContain('#7');
    expect(seen).toBe('intent'); // the row existed before the request left
    expect(s.asked).toEqual([['m1', 'acme/app']]);
    expect(s.calls).toHaveLength(1);
    expect(s.calls[0]).toMatchObject({
      url: 'https://api.github.com/repos/acme/app/pulls',
      method: 'POST',
      body: { title: 'Add login', head: 'feat/login', base: 'main', body: 'Adds the login page.' },
    });
    expect(s.calls[0]?.headers.authorization).toBe(`Bearer ${TOKEN}`);
    const [row] = [...s.rows.values()];
    expect(row?.state).toBe('done');
    expect(row?.input).toMatchObject({
      class: 'pr_open',
      target: 'github:acme/app',
      reversible: true,
      toolName: 'pr_open',
      missionId: 'm1',
      actor: 'mission:m1',
      undoRecipe: { repo: 'acme/app', head: 'feat/login', base: 'main' },
    });
    expect(row?.result).toEqual({
      number: 7,
      url: 'https://github.com/acme/app/pull/7',
      repo: 'acme/app',
    });
  });

  it('a non-2xx settles failed and the GitHub error text (which may carry a token) is not echoed', async () => {
    const s = setup(() =>
      json(422, { message: `Validation Failed for ${TOKEN}`, errors: [TOKEN] }),
    );
    const r = await run(s.tool);
    expect(r).toMatchObject({ ok: false, code: 'execution_failed' });
    expect(JSON.stringify(r)).not.toContain(TOKEN);
    expect(JSON.stringify(r)).toContain('422');
    const [row] = [...s.rows.values()];
    expect(row?.state).toBe('failed');
    expect(JSON.stringify([...s.rows.values()])).not.toContain(TOKEN);
  });

  it('a network failure settles failed with a fixed text', async () => {
    const s = setup(() => {
      throw new Error(`socket hang up ${TOKEN}`);
    });
    const r = await run(s.tool);
    expect(r).toMatchObject({ ok: false, error: expect.stringContaining('github_unreachable') });
    expect(JSON.stringify(r)).not.toContain(TOKEN);
    expect([...s.rows.values()][0]?.state).toBe('failed');
  });

  it('no token: no_github_credential, nothing recorded, nothing sent', async () => {
    const s = setup(undefined, { tokens: { tokenFor: async () => null } });
    const r = await run(s.tool);
    expect(r).toEqual({ ok: false, code: 'not_available', error: 'no_github_credential' });
    expect(s.rows.size).toBe(0);
    expect(s.calls).toHaveLength(0);
  });

  it('a token port that throws is the same fixed refusal', async () => {
    const s = setup(undefined, {
      tokens: {
        tokenFor: async () => {
          throw new Error(`vault says ${TOKEN}`);
        },
      },
    });
    const r = await run(s.tool);
    expect(r).toEqual({ ok: false, code: 'not_available', error: 'no_github_credential' });
    expect(s.rows.size).toBe(0);
  });

  it('refuses a malformed repo, head or base before asking for a token', async () => {
    const s = setup();
    const bad: Array<Record<string, unknown>> = [
      { ...ARGS, repo: '../x' },
      { ...ARGS, repo: 'acme/..' },
      { ...ARGS, repo: './app' },
      { ...ARGS, repo: 'acme/app/extra' },
      { ...ARGS, repo: 'acme app/x' },
      { ...ARGS, repo: 'https://github.com/acme/app' },
      { ...ARGS, repo: 7 },
      { ...ARGS, head: '--upload-pack=x' },
      { ...ARGS, head: 'a..b' },
      { ...ARGS, base: '' },
      { ...ARGS, title: '' },
      { ...ARGS, body: 7 },
    ];
    for (const a of bad) {
      const r = await run(s.tool, a);
      expect(r, JSON.stringify(a)).toMatchObject({ ok: false, code: 'input_invalid' });
    }
    expect(s.asked).toHaveLength(0);
    expect(s.calls).toHaveLength(0);
    expect(s.rows.size).toBe(0);
  });

  it('is not available outside a mission session', async () => {
    const s = setup(undefined, { resolveMission: () => null });
    expect(await run(s.tool)).toMatchObject({ ok: false, code: 'not_available' });
    expect(s.asked).toHaveLength(0);
  });

  it('a repeat call for the same PR is answered from the ledger and sends nothing', async () => {
    const s = setup();
    await run(s.tool);
    const again = await run(s.tool);
    expect(again.ok && again.value).toContain('already');
    expect(s.calls).toHaveLength(1);
  });

  it('a ledger refusal is a fixed text, not the thrown message', async () => {
    const s = setup(undefined, {
      ledger: {
        run: async () => {
          throw new Error(`secret_in_action ${TOKEN}`);
        },
      },
    });
    const r = await run(s.tool);
    expect(r).toEqual({ ok: false, code: 'execution_failed', error: 'pr_open_not_recorded' });
    expect(s.calls).toHaveLength(0);
  });

  it('PR_OPEN_META names the class and the repo target, and refuses an unreadable repo', () => {
    expect(PR_OPEN_META.effect).toBe('class');
    if (PR_OPEN_META.effect !== 'class') return;
    expect(PR_OPEN_META.classOf({ repo: 'acme/app' })).toEqual({
      class: 'pr_open',
      target: 'github:acme/app',
    });
    expect(PR_OPEN_META.classOf({ repo: '../x' })).toEqual({ refuse: 'repo_unreadable' });
    expect(PR_OPEN_META.classOf({})).toEqual({ refuse: 'repo_unreadable' });
  });
});

describe('pr_open undo port', () => {
  const recipe = { repo: 'acme/app', head: 'feat/login', base: 'main' };
  const action = (resultJson: string | null) => ({ missionId: 'm1', resultJson });

  it('closes the PR (PATCH state=closed) with the mission token for that repo', async () => {
    const gh = fakeGithub(() => json(200, { number: 7, state: 'closed' }));
    const asked: Array<[string, string]> = [];
    const undo = createPrOpenUndoPort({
      tokens: {
        async tokenFor(m, r) {
          asked.push([m, r]);
          return TOKEN;
        },
      },
      net: gh.net,
    });
    const out = await undo(recipe, action(JSON.stringify({ number: 7, repo: 'acme/app' })));
    expect(out).toEqual({ ok: true, result: { closed: 7 } });
    expect(gh.calls).toHaveLength(1);
    expect(gh.calls[0]).toMatchObject({
      url: 'https://api.github.com/repos/acme/app/pulls/7',
      method: 'PATCH',
      body: { state: 'closed' },
    });
    expect(gh.calls[0]?.headers.authorization).toBe(`Bearer ${TOKEN}`);
    expect(asked).toEqual([['m1', 'acme/app']]);
  });

  it('finds the PR by its head branch when the result has no number', async () => {
    const gh = fakeGithub((c) =>
      c.method === 'GET' ? json(200, [{ number: 9 }]) : json(200, { number: 9, state: 'closed' }),
    );
    const undo = createPrOpenUndoPort({ tokens: { tokenFor: async () => TOKEN }, net: gh.net });
    expect(await undo(recipe, action(null))).toEqual({ ok: true, result: { closed: 9 } });
    expect(gh.calls[0]?.url).toBe(
      'https://api.github.com/repos/acme/app/pulls?state=open&head=acme%3Afeat%2Flogin&per_page=2',
    );
    expect(gh.calls[1]?.url).toBe('https://api.github.com/repos/acme/app/pulls/9');
  });

  it('refuses a recipe that is not in normal form, and a failing close, without echoing the token', async () => {
    const gh = fakeGithub(() => json(403, { message: TOKEN }));
    const undo = createPrOpenUndoPort({ tokens: { tokenFor: async () => TOKEN }, net: gh.net });
    expect(await undo({ ...recipe, repo: '../x' }, action(null))).toEqual({
      ok: false,
      error: 'invalid_recipe',
    });
    expect(gh.calls).toHaveLength(0);
    const failed = await undo(recipe, action(JSON.stringify({ number: 7 })));
    expect(failed.ok).toBe(false);
    expect(JSON.stringify(failed)).not.toContain(TOKEN);
    expect(JSON.stringify(failed)).toContain('403');
  });

  it('no token at undo time is no_github_credential', async () => {
    const gh = fakeGithub(() => json(200, {}));
    const undo = createPrOpenUndoPort({ tokens: { tokenFor: async () => null }, net: gh.net });
    expect(await undo(recipe, action(JSON.stringify({ number: 7 })))).toEqual({
      ok: false,
      error: 'no_github_credential',
    });
    expect(gh.calls).toHaveLength(0);
  });
});
