// Plan 08 Task 1.5.4 (S17): the web `sandboxes.*` service returns the same documents the CLI
// prints, because both call packages/wiring/src/sandbox-admin.ts. The CLI half of the parity
// (`ethos sandbox ls --json` == `sandboxListDoc`) is apps/ethos/src/commands/__tests__/sandbox-admin-parity.test.ts.
import { resolveSandbox } from '@ethosagent/config';
import { collectExec } from '@ethosagent/execution-sandbox/testing';
import { EthosError } from '@ethosagent/types';
import { sandboxHealth, sandboxListDoc, showWorkspace } from '@ethosagent/wiring';
import { describe, expect, it } from 'vitest';
import { SANDBOX_HEALTH_TTL_MS, SandboxesService } from '../../services/sandboxes.service';
import { sandboxWorld, TOKEN } from './sandbox-world';

const NOW = 1_000_000_000_000;

describe('SandboxesService', () => {
  it('list is the same doc as the CLI (running goal, hibernated session, lost goal)', async () => {
    const { rt, service } = await sandboxWorld();
    const doc = await service.list();
    expect(doc).toEqual({ live: true, ...(await sandboxListDoc(rt, NOW)) });
    expect(doc.workspaces.map((w) => [w.key, w.state])).toEqual([
      ['goal:run', 'running'],
      ['session:s1', 'hibernated'],
      ['goal:lost', 'lost'],
    ]);
  });

  it('get equals show; a missing key is a not-found refusal with the CLI cause', async () => {
    const { rt, service } = await sandboxWorld();
    const shown = await showWorkspace(rt, 'goal:run', NOW);
    expect(await service.get('goal:run')).toEqual({ ...shown, root: '/workspace' });
    expect(await service.get('goal:none')).toEqual({
      ok: false,
      reason: 'not-found',
      message: 'no sandbox workspace goal:none',
    });
  });

  it('health is reused for SANDBOX_HEALTH_TTL_MS, then read again', async () => {
    const { rt, config } = await sandboxWorld();
    let now = 1_000;
    let catalogs = 0;
    const service = new SandboxesService({
      runtime: () => rt,
      secrets: {
        get: async () => null,
        set: async () => undefined,
        delete: async () => undefined,
        list: async () => [],
      },
      readSandboxConfig: async () => config,
      catalog: async () => {
        catalogs++;
        return [];
      },
      devProviders: ['fake'],
      ledgerExists: async () => true,
      clock: () => now,
    });
    const [a, b] = await Promise.all([service.health(), service.health()]);
    expect(a).toBe(b);
    now += SANDBOX_HEALTH_TTL_MS - 1;
    expect(await service.health()).toBe(a);
    expect(catalogs).toBe(1);
    now += 1;
    expect(await service.health()).toEqual(a);
    expect(catalogs).toBe(2);
  });

  it('health equals the doctor report, plus live', async () => {
    const { rt, service, config } = await sandboxWorld();
    const report = await sandboxHealth({
      cfg: resolveSandbox(config),
      devProviders: ['fake'],
      catalog: [],
      rt,
    });
    expect(await service.health()).toEqual({ live: true, ...report });
    expect(report.lostGoals).toBe(1);
  });

  it('hibernate of a hibernated row and destroy of a running goal are refused like the CLI', async () => {
    const { service, fake } = await sandboxWorld();
    expect(await service.hibernate('session:s1')).toMatchObject({
      ok: false,
      reason: 'not-hibernated',
    });
    expect(await service.destroy('goal:run', false)).toMatchObject({
      ok: false,
      reason: 'goal-running',
    });
    expect(fake.calls.filter((c) => c.method === 'destroy')).toHaveLength(0);
    expect(await service.destroy('goal:run', true)).toEqual({
      ok: true,
      key: 'goal:run',
      state: 'destroyed',
    });
  });

  it('activityTail is scrubbed of the bound secret', async () => {
    const { rt, service } = await sandboxWorld();
    await collectExec(
      (await rt.backendFor('fake')).exec('echo $TOK', { workspaceKey: 'goal:run' }),
    );
    const { events } = await service.activityTail('goal:run');
    expect(events.some((e) => e.kind === 'exec-start' && e.command === 'echo $TOK')).toBe(true);
    expect(events.some((e) => e.kind === 'exec-chunk')).toBe(true);
    expect(JSON.stringify(events)).not.toContain(TOKEN);
  });

  it('inspect refuses job: and eval: keys (the tool rule)', async () => {
    const { service } = await sandboxWorld();
    expect(await service.inspect({ key: 'job:j', op: 'ls' })).toMatchObject({ status: 'refused' });
  });

  it('with no borrowed runtime: list and health say live false, the rest NOT_CONFIGURED', async () => {
    const { service, unbind } = await sandboxWorld({ rows: false });
    unbind();
    expect(await service.list()).toEqual({ live: false, workspaces: [], providers: [] });
    expect((await service.health()).live).toBe(false);
    const err = await service.get('goal:x').catch((e: unknown) => e);
    expect(err).toBeInstanceOf(EthosError);
    expect((err as EthosError).code).toBe('NOT_CONFIGURED');
  });
});
