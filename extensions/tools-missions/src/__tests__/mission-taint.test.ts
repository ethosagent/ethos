// Safety envelope row "Tainted context + irreversible action": a turn that has read untrusted
// content cannot take an irreversible action. `pr_open` is reversible (undo closes it), so a tainted
// run may open one; the irreversible tool here is a test-only fake (real ones come in later phases).

import type { Tool } from '@ethosagent/types';
import { describe, expect, it } from 'vitest';
import { type RunTaintLink, withRunTaint } from '../../../../packages/core/src/scoped/run-taint';
import { createServiceCreateTool } from '../create';
import { createPrOpenTool } from '../pr';
import { refuseIfTainted } from '../taint';
import { ctx, fakeGithub, fakePrLedger, json } from './fixtures';

const link = (untrustedSeen: boolean): RunTaintLink => ({
  state: { untrustedSeen },
  open: true,
  mark() {},
});

function fakeIrreversibleTool(): { tool: Tool; ran: () => number } {
  let n = 0;
  return {
    ran: () => n,
    tool: {
      name: 'fake_irreversible',
      description: 'test only',
      schema: { type: 'object', properties: {} },
      capabilities: {},
      async execute() {
        const refused = refuseIfTainted();
        if (refused !== null) return refused;
        n++;
        return { ok: true, value: 'did it' };
      },
    },
  };
}

describe('taint', () => {
  it('an irreversible tool in a tainted run is refused with tainted_context and does not run', async () => {
    const f = fakeIrreversibleTool();
    const r = await withRunTaint(link(true), () => f.tool.execute({}, ctx()));
    expect(r).toEqual({ ok: false, code: 'not_available', error: 'tainted_context' });
    expect(f.ran()).toBe(0);
  });

  it('the same tool runs in a clean run and outside any run', async () => {
    const f = fakeIrreversibleTool();
    expect((await withRunTaint(link(false), () => f.tool.execute({}, ctx()))).ok).toBe(true);
    expect((await f.tool.execute({}, ctx())).ok).toBe(true);
    expect(f.ran()).toBe(2);
  });

  it('a closed link (the batch settled) is not taint', async () => {
    const f = fakeIrreversibleTool();
    const closed = { ...link(true), open: false };
    expect((await withRunTaint(closed, () => f.tool.execute({}, ctx()))).ok).toBe(true);
  });

  // MSN-003: a paid service_create is judged as an irreversible payment, so a tainted run is
  // refused before it holds any budget; a free one is reversible and stays allowed.
  function serviceTool() {
    const seen = { holds: 0, created: 0 };
    const tool = createServiceCreateTool({
      ledger: {
        async run(input, effect) {
          await effect();
          return { status: 'ran', action: { id: input.idempotencyKey } };
        },
      },
      services: {
        available: async () => true,
        async create() {
          seen.created++;
          return { ok: true, ref: 'r' };
        },
        archive: async () => ({ ok: true }),
      },
      resolveMission: () => ({ missionId: 'm1' }),
      budget: {
        async reserve() {
          seen.holds++;
          return { ok: true, reservation: { id: 'h1' } };
        },
      },
    }) as Tool;
    return { tool, seen };
  }

  it('a paid service_create in a tainted run is refused and takes no hold', async () => {
    const s = serviceTool();
    const r = await withRunTaint(link(true), () =>
      s.tool.execute({ name: 'postgres-neon', usd: 5 }, ctx()),
    );
    expect(r).toEqual({ ok: false, code: 'not_available', error: 'tainted_context' });
    expect(s.seen).toEqual({ holds: 0, created: 0 });
  });

  it('a free service_create in a tainted run, and a paid one in a clean run, are allowed', async () => {
    const free = serviceTool();
    expect(
      (await withRunTaint(link(true), () => free.tool.execute({ name: 'a', usd: 0 }, ctx()))).ok,
    ).toBe(true);
    const paid = serviceTool();
    expect(
      (await withRunTaint(link(false), () => paid.tool.execute({ name: 'a', usd: 5 }, ctx()))).ok,
    ).toBe(true);
  });

  it('pr_open in a tainted run is allowed: it is reversible', async () => {
    const l = fakePrLedger();
    const gh = fakeGithub(() =>
      json(201, { number: 3, html_url: 'https://github.com/acme/app/pull/3' }),
    );
    const tool = createPrOpenTool({
      ledger: l.ledger,
      tokens: { tokenFor: async () => 'tok' },
      resolveMission: () => ({ missionId: 'm1' }),
      net: gh.net,
    }) as Tool;
    const r = await withRunTaint(link(true), () =>
      tool.execute(
        { repo: 'acme/app', head: 'feat/x', base: 'main', title: 't', body: 'b' },
        ctx(),
      ),
    );
    expect(r.ok).toBe(true);
    expect(gh.calls).toHaveLength(1);
    expect([...l.rows.values()][0]?.input.reversible).toBe(true);
  });
});
