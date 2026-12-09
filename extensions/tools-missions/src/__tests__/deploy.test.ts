// Task 3.2: `deploy` and `rollback` (level 3). Enforcers: `createDeployTool`, `createRollbackTool`,
// `DEPLOY_META` / `ROLLBACK_META` (deploy.ts). The canary itself (window, probe, timers) is
// mission-runner's `watchCanary` (ship.test.ts); here the canary is a port that calls back into the
// tool's own rollback (no production wiring binds a canary yet).
import type { Tool } from '@ethosagent/types';
import { describe, expect, it } from 'vitest';
import {
  type CanaryPort,
  DEPLOY_META,
  type DeployRecipe,
  type RemoteDeployPort,
  ROLLBACK_META,
} from '../deploy';
import {
  COMPOSE,
  ctx,
  deploySetup,
  IMG_A,
  LOCAL_ARGS,
  LOCAL_TARGET,
  PORT,
  PREV,
  UP,
} from './deploy-fixtures';

const run = (t: Tool<never>, args: unknown) => t.execute(args as never, ctx());
const value = (r: Awaited<ReturnType<typeof run>>): string =>
  r.ok ? r.value : `${r.code}: ${r.error}`;

describe('DEPLOY_META / ROLLBACK_META', () => {
  const classOf = (m: typeof DEPLOY_META, a: Record<string, unknown>) =>
    m.effect === 'class' ? m.classOf(a) : null;

  it('name the class and a target that carries port and compose', () => {
    expect(classOf(DEPLOY_META, LOCAL_ARGS)).toEqual({ class: 'deploy', target: LOCAL_TARGET });
    expect(classOf(ROLLBACK_META, { ...LOCAL_ARGS, deploy_action_id: 'a1' })).toEqual({
      class: 'rollback',
      target: LOCAL_TARGET,
    });
    expect(classOf(DEPLOY_META, { target: 'vercel', project: 'habit-web' })).toEqual({
      class: 'deploy',
      target: 'deploy:vercel:habit-web',
    });
  });

  it('normalise the compose path, refuse what cannot be one', () => {
    expect(
      classOf(DEPLOY_META, { ...LOCAL_ARGS, compose: './deploy/../docker-compose.yml' }),
    ).toEqual({
      class: 'deploy',
      target: LOCAL_TARGET,
    });
    for (const compose of ['/etc/x.yml', '../x.yml', 'a b.yml', '', 7, 'a:b.yml']) {
      expect(classOf(DEPLOY_META, { ...LOCAL_ARGS, compose })).toEqual({
        refuse: 'deploy_target_unreadable',
      });
    }
    for (const port of [0, 70000, 1.5, '3000', undefined]) {
      expect(classOf(DEPLOY_META, { ...LOCAL_ARGS, port })).toEqual({
        refuse: 'deploy_target_unreadable',
      });
    }
    for (const project of ['..', 'a/b', 'a?b', '']) {
      expect(classOf(DEPLOY_META, { target: 'vercel', project })).toEqual({
        refuse: 'deploy_target_unreadable',
      });
    }
    expect(classOf(DEPLOY_META, { target: 'ssh' })).toEqual({ refuse: 'deploy_target_unreadable' });
  });
});

describe('deploy: gates', () => {
  it('is refused at level 2: nothing is recorded and nothing runs', async () => {
    const s = deploySetup({ level: 2 });
    const r = await run(s.deploy as never, LOCAL_ARGS);
    expect(value(r)).toContain('above_level');
    expect(s.rows).toEqual([]);
    expect(s.calls).toEqual([]);
  });

  it('is refused when the level is unknown', async () => {
    const s = deploySetup();
    s.deps.levelOf = async () => {
      throw new Error('store down');
    };
    const t = (await import('../deploy')).createDeployTool(s.deps);
    expect(value(await run(t as never, LOCAL_ARGS))).toContain('above_level');
    expect(s.rows).toEqual([]);
  });

  it('is refused for a session that is not a mission goal', async () => {
    const s = deploySetup();
    s.deps.resolveMission = () => null;
    const t = (await import('../deploy')).createDeployTool(s.deps);
    expect(value(await run(t as never, LOCAL_ARGS))).toContain('not a mission session');
    expect(s.rows).toEqual([]);
  });

  it('a remote target with no credential port answers no_deploy_credential and records nothing', async () => {
    const s = deploySetup();
    const r = await run(s.deploy as never, { target: 'vercel', project: 'habit-web' });
    expect(value(r)).toContain('no_deploy_credential');
    expect(s.rows).toEqual([]);
  });

  it('refuses a malformed argument as input_invalid', async () => {
    const s = deploySetup();
    const r = await run(s.deploy as never, { target: 'local', compose: '/etc/x', port: PORT });
    expect(r).toMatchObject({ ok: false, code: 'input_invalid', field: 'compose' });
    expect(s.rows).toEqual([]);
  });
});

function fakeRemote(opts: { previous?: string | null; failDeploy?: boolean } = {}) {
  const calls: string[] = [];
  const port: RemoteDeployPort = {
    async previousArtifact(project) {
      calls.push(`previous:${project}`);
      return opts.previous === undefined ? 'dpl_prev' : opts.previous;
    },
    async deploy(project) {
      calls.push(`deploy:${project}`);
      return opts.failDeploy ? null : { artifactId: 'dpl_new' };
    },
    async redeploy(project, artifactId) {
      calls.push(`redeploy:${project}:${artifactId}`);
      return true;
    },
  };
  return { port, calls };
}

describe('deploy: record, previous artifact id', () => {
  it('records the intent BEFORE the effect and the previous artifact id in the recipe', async () => {
    const remote = fakeRemote();
    const s = deploySetup({ remote: remote.port });
    const orig = remote.port.deploy;
    let stateWhenDeploying: string | undefined;
    remote.port.deploy = async (p, m) => {
      stateWhenDeploying = s.rows[0]?.state;
      return orig(p, m);
    };
    const r = await run(s.deploy as never, { target: 'vercel', project: 'habit-web' });
    expect(r).toMatchObject({ ok: true });
    expect(stateWhenDeploying).toBe('intent');
    expect(s.rows).toHaveLength(1);
    const row = s.rows[0];
    expect(row?.input).toMatchObject({
      class: 'deploy',
      toolName: 'deploy',
      target: 'deploy:vercel:habit-web',
      reversible: true,
      missionId: 'm1',
      goalId: 'g1',
      actor: 'mission:m1',
    });
    expect(row?.input.undoRecipe).toMatchObject({ kind: 'vercel', previousArtifactId: 'dpl_prev' });
    expect(row?.state).toBe('done');
    expect(remote.calls).toEqual(['previous:habit-web', 'deploy:habit-web']);
  });

  it('a local deploy records an artifact id derived from the images it replaces', async () => {
    const s = deploySetup({ world: { containers: [PREV] } });
    expect(await run(s.deploy as never, LOCAL_ARGS)).toMatchObject({ ok: true });
    const recipe = s.rows[0]?.input.undoRecipe as DeployRecipe;
    expect(recipe.previousArtifactId).toMatch(/^local:[0-9a-f]{64}$/);
    expect(recipe).toMatchObject({ kind: 'local', compose: COMPOSE, port: PORT });
    expect(recipe.previousImages).toEqual([{ service: 'web', ref: 'app:1', id: IMG_A }]);
  });

  it('the first deploy has no previous artifact', async () => {
    const s = deploySetup();
    await run(s.deploy as never, LOCAL_ARGS);
    expect(s.rows[0]?.input.undoRecipe).toMatchObject({ kind: 'local', previousArtifactId: null });
  });

  it('a deploy the target rejects settles failed', async () => {
    const remote = fakeRemote({ failDeploy: true });
    const s = deploySetup({ remote: remote.port });
    const r = await run(s.deploy as never, { target: 'vercel', project: 'habit-web' });
    expect(r).toMatchObject({ ok: false, code: 'execution_failed' });
    expect(s.rows[0]?.state).toBe('failed');
  });

  it('with no canary port it says so', async () => {
    const s = deploySetup();
    expect(value(await run(s.deploy as never, LOCAL_ARGS))).toContain('no canary');
  });
});

/** A canary whose probe failed: it calls the tool's own rollback. */
const failingCanary: CanaryPort = async (i) => {
  const rb = await i.rollback('status_500');
  return rb.ok
    ? {
        outcome: 'rolled_back',
        reason: 'status_500',
        ...(rb.actionId ? { rollbackActionId: rb.actionId } : {}),
      }
    : { outcome: 'rollback_failed', reason: 'status_500', error: rb.error ?? 'x' };
};

describe('deploy: automatic rollback', () => {
  it('a forced bad deploy is rolled back by a NEW ledger action whose parent is the deploy', async () => {
    const s = deploySetup({ world: { containers: [PREV] }, canary: failingCanary });
    const r = await run(s.deploy as never, LOCAL_ARGS);
    expect(r).toMatchObject({ ok: false, code: 'execution_failed' });
    expect(value(r)).toContain('rolled_back');
    expect(s.rows.map((x) => x.input.class)).toEqual(['deploy', 'rollback']);
    const [deploy, rollback] = s.rows;
    expect(rollback?.input.parentActionId).toBe(deploy?.id);
    expect(rollback?.input).toMatchObject({
      toolName: 'rollback',
      target: LOCAL_TARGET,
      reversible: false,
    });
    expect(rollback?.state).toBe('done');
    expect(deploy?.state).toBe('done');
    // the rollback restored the recorded image, then brought the stack back up from it
    expect(s.cmds().slice(-2)).toEqual([`tag ${IMG_A} app:1`, UP]);
  });

  it('the canary receives the deploy action id and the target', async () => {
    let seen: unknown;
    const s = deploySetup({
      canary: async (i) => {
        seen = { id: i.deployActionId, target: i.target, mission: i.missionId };
        return { outcome: 'healthy', probes: 7 };
      },
    });
    const r = await run(s.deploy as never, LOCAL_ARGS);
    expect(r).toMatchObject({ ok: true });
    expect(value(r)).toContain('canary healthy');
    expect(seen).toEqual({ id: 'act1', target: LOCAL_TARGET, mission: 'm1' });
    expect(s.rows).toHaveLength(1);
  });

  it('a rollback that fails is reported as an error naming it', async () => {
    const s = deploySetup({
      world: { containers: [PREV], failTag: true },
      canary: failingCanary,
    });
    const r = await run(s.deploy as never, LOCAL_ARGS);
    expect(value(r)).toContain('rollback_failed');
    expect(s.rows.map((x) => [x.input.class, x.state])).toEqual([
      ['deploy', 'done'],
      ['rollback', 'failed'],
    ]);
  });

  it('a canary port that throws leaves the deploy done and says the canary did not run', async () => {
    const s = deploySetup({
      canary: async () => {
        throw new Error('timer broke');
      },
    });
    const r = await run(s.deploy as never, LOCAL_ARGS);
    expect(value(r)).toContain('canary_unavailable');
    expect(s.rows[0]?.state).toBe('done');
  });
});

describe('rollback tool', () => {
  it('rolls a deploy back as its own action, parent set, one budget hold each', async () => {
    const holds: Array<{ usd: number }> = [];
    const s = deploySetup({
      world: { containers: [PREV] },
      budget: {
        async reserve(i) {
          holds.push({ usd: i.usd });
          return { ok: true, reservation: { id: `hold${holds.length}` } };
        },
      },
    });
    await run(s.deploy as never, LOCAL_ARGS);
    const r = await run(s.rollback as never, { ...LOCAL_ARGS, deploy_action_id: 'act1' });
    expect(r).toMatchObject({ ok: true });
    expect(s.rows.map((x) => x.input.class)).toEqual(['deploy', 'rollback']);
    expect(s.rows[1]?.input.parentActionId).toBe('act1');
    expect(holds).toHaveLength(2);
    expect(s.rows.map((x) => x.input.reservationId)).toEqual(['hold1', 'hold2']);
  });

  it('a refused budget hold records nothing', async () => {
    const s = deploySetup({
      budget: { reserve: async () => ({ ok: false, code: 'over_global_cap' }) },
    });
    const r = await run(s.deploy as never, LOCAL_ARGS);
    expect(value(r)).toContain('budget_refused');
    expect(s.rows).toEqual([]);
    // the images are read (read-only) before the hold; nothing was brought up
    expect(s.cmds().some((c) => c.includes(' up '))).toBe(false);
  });

  it('refuses a deploy it cannot find, one of another mission, an unfinished one, another target', async () => {
    const s = deploySetup({ world: { containers: [PREV] } });
    await run(s.deploy as never, LOCAL_ARGS);
    const ask = (over: Record<string, unknown>) =>
      run(s.rollback as never, { ...LOCAL_ARGS, deploy_action_id: 'act1', ...over });
    expect(value(await ask({ deploy_action_id: 'nope' }))).toContain('deploy_not_found');
    expect(value(await ask({ port: 3001 }))).toContain('target_mismatch');
    const row = s.rows[0];
    if (row) row.input.missionId = 'other';
    expect(value(await ask({}))).toContain('deploy_not_found');
    if (row) {
      row.input.missionId = 'm1';
      row.state = 'failed';
    }
    expect(value(await ask({}))).toContain('deploy_not_done');
    expect(s.rows.map((x) => x.input.class)).toEqual(['deploy']);
  });

  it('refuses a rollback of a rollback', async () => {
    const s = deploySetup({ world: { containers: [PREV] }, canary: failingCanary });
    await run(s.deploy as never, LOCAL_ARGS);
    const r = await run(s.rollback as never, { ...LOCAL_ARGS, deploy_action_id: 'act2' });
    expect(value(r)).toContain('deploy_not_found');
  });

  it('is refused at level 2', async () => {
    const s = deploySetup({ level: 2 });
    const r = await run(s.rollback as never, { ...LOCAL_ARGS, deploy_action_id: 'act1' });
    expect(value(r)).toContain('above_level');
  });
});

describe('rollback: newest deploy only, once (S2)', () => {
  const back = (s: ReturnType<typeof deploySetup>, id: string) =>
    run(s.rollback as never, { ...LOCAL_ARGS, deploy_action_id: id });
  const twoDeploys = async () => {
    const s = deploySetup({ world: { containers: [PREV] } });
    await run(s.deploy as never, LOCAL_ARGS);
    await run(s.deploy as never, LOCAL_ARGS);
    expect(s.rows.map((x) => [x.id, x.input.class, x.state])).toEqual([
      ['act1', 'deploy', 'done'],
      ['act2', 'deploy', 'done'],
    ]);
    return s;
  };

  it('refuses the older of two deploys as not_latest_deploy: nothing runs, nothing is recorded', async () => {
    const s = await twoDeploys();
    const before = s.calls.length;
    const r = await back(s, 'act1');
    expect(r).toMatchObject({ ok: false, code: 'not_available' });
    expect(value(r)).toContain('not_latest_deploy');
    expect(s.calls.length).toBe(before);
    expect(s.rows).toHaveLength(2);
  });

  it('a second rollback of the same deploy is already_rolled_back, not a second restore', async () => {
    const s = deploySetup({ world: { containers: [PREV] } });
    await run(s.deploy as never, LOCAL_ARGS);
    expect(await back(s, 'act1')).toMatchObject({ ok: true });
    const before = s.calls.length;
    const again = await back(s, 'act1');
    expect(again).toMatchObject({ ok: false, code: 'not_available' });
    expect(value(again)).toContain('already_rolled_back');
    expect(s.calls.length).toBe(before);
    expect(s.rows.map((x) => x.input.class)).toEqual(['deploy', 'rollback']);
  });

  it('a deploy the canary rolled back cannot be rolled back again by the tool', async () => {
    const s = deploySetup({ world: { containers: [PREV] }, canary: failingCanary });
    await run(s.deploy as never, LOCAL_ARGS);
    expect(value(await back(s, 'act1'))).toContain('already_rolled_back');
    expect(s.rows).toHaveLength(2);
  });

  it('once the newest deploy is rolled back, the one before it is the newest live one', async () => {
    const s = await twoDeploys();
    expect(await back(s, 'act2')).toMatchObject({ ok: true });
    expect(await back(s, 'act1')).toMatchObject({ ok: true });
    expect(s.rows.map((x) => [x.input.class, x.input.parentActionId ?? null])).toEqual([
      ['deploy', null],
      ['deploy', null],
      ['rollback', 'act2'],
      ['rollback', 'act1'],
    ]);
  });

  it('a rollback that failed may be tried again, under a new key', async () => {
    const s = deploySetup({ world: { containers: [PREV], failTag: true } });
    await run(s.deploy as never, LOCAL_ARGS);
    expect(value(await back(s, 'act1'))).toContain('rollback failed');
    s.world.failTag = false;
    expect(await back(s, 'act1')).toMatchObject({ ok: true });
    const keys = s.rows.slice(1).map((x) => x.input.idempotencyKey);
    expect(keys[0]).toMatch(/#0$/);
    expect(keys[1]).toMatch(/#1$/);
    expect(s.rows.map((x) => x.state)).toEqual(['done', 'failed', 'done']);
  });
});

describe('rollback tool: remote', () => {
  it('a remote rollback redeploys the recorded previous artifact; none recorded is refused', async () => {
    const remote = fakeRemote({ previous: 'dpl_prev' });
    const s = deploySetup({ remote: remote.port });
    await run(s.deploy as never, { target: 'vercel', project: 'habit-web' });
    const r = await run(s.rollback as never, {
      target: 'vercel',
      project: 'habit-web',
      deploy_action_id: 'act1',
    });
    expect(r).toMatchObject({ ok: true });
    expect(remote.calls).toContain('redeploy:habit-web:dpl_prev');

    const first = fakeRemote({ previous: null });
    const s2 = deploySetup({ remote: first.port });
    await run(s2.deploy as never, { target: 'vercel', project: 'habit-web' });
    const r2 = await run(s2.rollback as never, {
      target: 'vercel',
      project: 'habit-web',
      deploy_action_id: 'act1',
    });
    expect(value(r2)).toContain('no_previous_artifact');
    expect(s2.rows.map((x) => x.input.class)).toEqual(['deploy']);
  });
});
