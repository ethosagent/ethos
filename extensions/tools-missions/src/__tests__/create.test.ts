// Task 5.2: `repo_create` and `service_create` (level 4). GitHub is a fake fetch injected into
// `safeFetch`; the service provider and the ledger are structural fakes (tools-missions may not
// import mission-runner). The grant gate's own verdicts are pinned in packages/wiring
// `mission-l4-create.test.ts`, which may import both layers.
import type { Tool } from '@ethosagent/types';
import { describe, expect, it } from 'vitest';
import {
  type CreateDeps,
  type CreateLedgerPort,
  type CreateRecordInput,
  createRepoCreateTool,
  createRepoCreateUndoPort,
  createServiceCreateTool,
  createServiceCreateUndoPort,
  REPO_CREATE_META,
  SERVICE_CREATE_META,
  type ServicePort,
} from '../create';
import { ctx, fakeGithub, json } from './fixtures';

const TOKEN = 'ghs_SECRETinstallationTOKEN0123456789abcdef';

interface Row {
  input: CreateRecordInput;
  state: 'intent' | 'done' | 'failed';
  result?: unknown;
  costUsd?: number;
}

function fakeLedger() {
  const rows = new Map<string, Row>();
  let current: Row | null = null;
  const ledger: CreateLedgerPort = {
    async run(input, effect) {
      if (rows.has(input.idempotencyKey)) {
        return { status: 'skip', action: { id: input.idempotencyKey } };
      }
      const row: Row = { input, state: 'intent' };
      rows.set(input.idempotencyKey, row);
      current = row;
      const out = await effect();
      current = null;
      row.state = out.state ?? 'done';
      if (out.result !== undefined) row.result = out.result;
      if (out.costUsd !== undefined) row.costUsd = out.costUsd;
      return { status: 'ran', action: { id: input.idempotencyKey } };
    },
  };
  return { ledger, rows, stateNow: () => current?.state ?? null };
}

function fakeServices(over: Partial<ServicePort> = {}) {
  const created: string[] = [];
  const archived: string[] = [];
  const services: ServicePort = {
    available: async () => true,
    async create(_missionId, name) {
      created.push(name);
      return { ok: true, ref: `ref-${name}` };
    },
    async archive(_missionId, name) {
      archived.push(name);
      return { ok: true };
    },
    ...over,
  };
  return { services, created, archived };
}

function repoSetup(
  answer: Parameters<typeof fakeGithub>[0] = () =>
    json(201, { full_name: 'acme/habit-a', html_url: 'https://github.com/acme/habit-a' }),
  over: Partial<CreateDeps> = {},
) {
  const l = fakeLedger();
  const gh = fakeGithub(answer);
  const asked: Array<[string, string]> = [];
  const tool = createRepoCreateTool({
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

describe('repo_create', () => {
  it('records intent, creates a private repo in the org, settles done', async () => {
    let seen: string | null = null;
    let s!: ReturnType<typeof repoSetup>;
    s = repoSetup(() => {
      seen = s.stateNow();
      return json(201, { html_url: 'https://github.com/acme/habit-a' });
    });
    const r = await s.tool.execute({ repo: 'acme/habit-a' }, ctx());
    expect(r).toMatchObject({ ok: true });
    expect(seen).toBe('intent'); // the row existed before the request left
    expect(s.asked).toEqual([['m1', 'acme/habit-a']]);
    expect(s.calls).toHaveLength(1);
    expect(s.calls[0]).toMatchObject({
      url: 'https://api.github.com/orgs/acme/repos',
      method: 'POST',
      body: { name: 'habit-a', private: true },
    });
    expect(s.calls[0]?.headers.authorization).toBe(`Bearer ${TOKEN}`);
    const [row] = [...s.rows.values()];
    expect(row?.state).toBe('done');
    expect(row?.input).toMatchObject({
      class: 'repo_create',
      target: 'github:acme/habit-a',
      reversible: true,
      toolName: 'repo_create',
      actor: 'mission:m1',
      undoRecipe: { kind: 'repo', repo: 'acme/habit-a' },
    });
  });

  it('no credential: no_github_credential, nothing recorded, nothing sent', async () => {
    const s = repoSetup(undefined, { tokens: { tokenFor: async () => null } });
    const r = await s.tool.execute({ repo: 'acme/habit-a' }, ctx());
    expect(r).toMatchObject({ ok: false, code: 'not_available', error: 'no_github_credential' });
    expect(s.rows.size).toBe(0);
    expect(s.calls).toHaveLength(0);
  });

  it('a non-2xx settles failed and the error body (which may carry a token) is not echoed', async () => {
    const s = repoSetup(() => json(422, { message: `name taken ${TOKEN}` }));
    const r = await s.tool.execute({ repo: 'acme/habit-a' }, ctx());
    expect(r).toMatchObject({ ok: false, code: 'execution_failed' });
    expect(JSON.stringify(r)).not.toContain(TOKEN);
    expect([...s.rows.values()][0]?.state).toBe('failed');
  });

  it('refuses a malformed repo before any ledger row', async () => {
    const s = repoSetup();
    for (const repo of ['acme', '../x', 'a/b/c', 42]) {
      expect(await s.tool.execute({ repo }, ctx())).toMatchObject({ ok: false });
    }
    expect(s.rows.size).toBe(0);
  });

  it('declares class repo_create with the github target', () => {
    expect(REPO_CREATE_META.effect).toBe('class');
    if (REPO_CREATE_META.effect !== 'class') return;
    expect(REPO_CREATE_META.classOf({ repo: 'acme/habit-a' })).toEqual({
      class: 'repo_create',
      target: 'github:acme/habit-a',
    });
    expect(REPO_CREATE_META.classOf({ repo: '../x' })).toEqual({ refuse: 'repo_unreadable' });
  });

  it('undo ARCHIVES the repo: one PATCH archived:true, never a DELETE', async () => {
    const gh = fakeGithub(() => json(200, { archived: true }));
    const undo = createRepoCreateUndoPort({
      tokens: { tokenFor: async () => TOKEN },
      net: gh.net,
    });
    const out = await undo({ kind: 'repo', repo: 'acme/habit-a' }, { missionId: 'm1' });
    expect(out).toMatchObject({ ok: true });
    expect(gh.calls).toHaveLength(1);
    expect(gh.calls[0]).toMatchObject({
      method: 'PATCH',
      url: 'https://api.github.com/repos/acme/habit-a',
      body: { archived: true },
    });
    expect(gh.calls.some((c) => c.method === 'DELETE')).toBe(false);
  });

  it('undo with a bad recipe or no credential does nothing', async () => {
    const gh = fakeGithub(() => json(200, {}));
    const noToken = createRepoCreateUndoPort({
      tokens: { tokenFor: async () => null },
      net: gh.net,
    });
    expect(await noToken({ kind: 'repo', repo: 'acme/habit-a' }, { missionId: 'm1' })).toEqual({
      ok: false,
      error: 'no_github_credential',
    });
    const undo = createRepoCreateUndoPort({ tokens: { tokenFor: async () => TOKEN }, net: gh.net });
    expect(await undo({ kind: 'repo', repo: '../x' }, { missionId: 'm1' })).toEqual({
      ok: false,
      error: 'invalid_recipe',
    });
    expect(gh.calls).toHaveLength(0);
  });
});

describe('service_create', () => {
  function serviceSetup(over: Partial<ServicePort> = {}) {
    const l = fakeLedger();
    const f = fakeServices(over);
    const tool = createServiceCreateTool({
      ledger: l.ledger,
      services: f.services,
      resolveMission: () => ({ missionId: 'm1' }),
    }) as Tool;
    return { tool, ...l, ...f };
  }

  it('records intent, creates the service, settles done with the estimated cost', async () => {
    const s = serviceSetup();
    const r = await s.tool.execute({ name: 'postgres-neon', usd: 5 }, ctx());
    expect(r).toMatchObject({ ok: true });
    expect(s.created).toEqual(['postgres-neon']);
    const [row] = [...s.rows.values()];
    expect(row).toMatchObject({ state: 'done', costUsd: 5 });
    expect(row?.input).toMatchObject({
      class: 'service_create',
      target: 'service:postgres-neon',
      reversible: true,
      undoRecipe: { kind: 'service', name: 'postgres-neon' },
    });
  });

  it('no provider bound: not_available, nothing recorded', async () => {
    const s = serviceSetup({ available: async () => false });
    const r = await s.tool.execute({ name: 'postgres-neon' }, ctx());
    expect(r).toMatchObject({ ok: false, code: 'not_available', error: 'no_service_provider' });
    expect(s.rows.size).toBe(0);
    expect(s.created).toEqual([]);
  });

  it('a provider refusal settles failed', async () => {
    const s = serviceSetup({ create: async () => ({ ok: false, code: 'quota' }) });
    const r = await s.tool.execute({ name: 'postgres-neon' }, ctx());
    expect(r).toMatchObject({ ok: false, code: 'execution_failed' });
    expect([...s.rows.values()][0]?.state).toBe('failed');
  });

  it('refuses a bad name or a negative or non-finite cost before any row', async () => {
    const s = serviceSetup();
    for (const args of [
      { name: '../x' },
      { name: 'a b' },
      { name: 'ok', usd: -1 },
      { name: 'ok', usd: Number.NaN },
    ]) {
      expect(await s.tool.execute(args, ctx())).toMatchObject({ ok: false, code: 'input_invalid' });
    }
    expect(s.rows.size).toBe(0);
  });

  it('declares class service_create with the service target and the stated cost', () => {
    if (SERVICE_CREATE_META.effect !== 'class') throw new Error('class expected');
    expect(SERVICE_CREATE_META.classOf({ name: 'postgres-neon', usd: 5 })).toEqual({
      class: 'service_create',
      target: 'service:postgres-neon',
      usd: 5,
    });
    expect(SERVICE_CREATE_META.classOf({ name: 'postgres-neon' })).toEqual({
      class: 'service_create',
      target: 'service:postgres-neon',
    });
    // A cost we cannot read is never taken for free.
    expect(SERVICE_CREATE_META.classOf({ name: 'x', usd: 'five' })).toEqual({
      refuse: 'usd_unreadable',
    });
  });

  it('undo ARCHIVES the service through the port; it never deletes', async () => {
    const f = fakeServices();
    const undo = createServiceCreateUndoPort({ services: f.services });
    const out = await undo({ kind: 'service', name: 'postgres-neon' }, { missionId: 'm1' });
    expect(out).toMatchObject({ ok: true });
    expect(f.archived).toEqual(['postgres-neon']);
    expect(Object.keys(f.services)).not.toContain('delete');
    expect(await undo({ kind: 'service', name: '../x' }, { missionId: 'm1' })).toEqual({
      ok: false,
      error: 'invalid_recipe',
    });
  });
});
