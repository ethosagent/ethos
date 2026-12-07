// Tasks 3.1/3.2 on the composed rig (mission-act-rig.ts): `composeLoopMissions` registers `pr_merge`,
// `deploy` and `rollback` on the mission loop, the grant gate is the first `before_tool_call`
// handler, and the real ledger records what they do. Fakes only at the edges: the deploy provider
// and GitHub (a fake `fetch` under the real `safeFetch`). Production binds neither (UNBOUND_*).

import type { PrNetSeams, RemoteDeployPort } from '@ethosagent/tools-missions';
import type { BeforeToolCallPayload, Goal, Tool } from '@ethosagent/types';
import { afterEach, describe, expect, it } from 'vitest';
import {
  type ActRig,
  type ActRigOptions,
  activate,
  actRig,
  charterYaml,
  seedBrief,
  toolCtx,
} from './mission-act-rig';

const rigs: ActRig[] = [];
const rig = (o?: ActRigOptions): ActRig => {
  const r = actRig(o);
  rigs.push(r);
  return r;
};
afterEach(async () => {
  for (const r of rigs.splice(0)) await r.dispose();
});

const GRANT =
  '{ spend: { usd_per_day: 10 }, github: { org: acme, repos: [app] }, deploy: [{ vercel: { projects: [app] } }] }';
const HEAD = 'a'.repeat(40);
const DEPLOY = { target: 'vercel', project: 'app' };
const MERGE = { repo: 'acme/app', number: 7 };

async function goalAt(r: ActRig, level: number): Promise<Goal> {
  seedBrief(r.lazy);
  await activate(r, 'm1', charterYaml('m1', { think: true, level, grant: GRANT }));
  await r.rt.tick();
  const [goal] = r.goals.list();
  if (goal === undefined) throw new Error('the tick created no goal');
  return goal;
}

/** The hook the loop fires first, then the tool when the gate allows it. */
async function call(r: ActRig, goal: Goal, name: string, args: Record<string, unknown>) {
  const sessionKey = `goal:${goal.id}:1`;
  r.sessions.set('sid-1', sessionKey);
  const payload: BeforeToolCallPayload = {
    sessionId: 'sid-1',
    toolCallId: `c-${name}`,
    toolName: name,
    args,
  };
  const gate = await r.hooks.fireModifying('before_tool_call', payload);
  const tool = r.tools.get(name) as Tool | undefined;
  const result = await tool?.execute(args, toolCtx({ sessionKey, sessionId: 'sid-1' }));
  return { gate, result };
}

function fakeRemote(onDeploy: () => void = () => {}) {
  const redeployed: Array<[string, string]> = [];
  const remote: RemoteDeployPort = {
    previousArtifact: async () => 'art-1',
    deploy: async () => {
      onDeploy();
      return { artifactId: 'art-2' };
    },
    redeploy: async (project, id) => {
      redeployed.push([project, id]);
      return true;
    },
  };
  return { remote, redeployed };
}

const json = (status: number, body: unknown): Response =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

/** GitHub where the PR is mergeable and green but the merge PUT never answers. */
function githubWherePutTimesOut(): PrNetSeams {
  const fetchImpl = (async (url: string | URL | Request, init?: RequestInit) => {
    const u = new URL(String(url));
    const method = init?.method ?? 'GET';
    if (method === 'PUT') throw new TypeError('fetch failed: timeout');
    if (u.pathname.endsWith('/status')) return json(200, { state: 'success', total_count: 1 });
    if (u.pathname.endsWith('/check-runs')) return json(200, { total_count: 0, check_runs: [] });
    if (u.pathname.endsWith('/check-suites'))
      return json(200, { total_count: 0, check_suites: [] });
    return json(200, {
      state: 'open',
      merged: false,
      draft: false,
      mergeable_state: 'clean',
      head: { sha: HEAD },
      base: { ref: 'main', sha: 'c'.repeat(40) },
    });
  }) as typeof fetch;
  return { fetchImpl, resolveHost: async () => ['140.82.112.3'] };
}

describe('deploy and rollback are registered on the mission loop', () => {
  it('registers pr_merge, deploy and rollback beside git_push and pr_open', () => {
    const r = rig();
    for (const name of ['pr_merge', 'deploy', 'rollback', 'git_push', 'pr_open']) {
      expect(r.tools.has(name), name).toBe(true);
    }
  });

  it('an L3 mission deploys through its goal: the gate allows it and the ledger goes intent to done', async () => {
    const seen: string[] = [];
    const { remote } = fakeRemote();
    const r = rig({ ports: { deploy: { ...UNUSED, remote: () => remote } } });
    remote.deploy = async () => {
      seen.push(
        ...r
          .rawStore()
          .listActions('m1')
          .map((a) => a.state),
      );
      return { artifactId: 'art-2' };
    };
    const goal = await goalAt(r, 3);
    const { gate, result } = await call(r, goal, 'deploy', DEPLOY);
    expect(gate).toEqual({});
    expect(result).toMatchObject({ ok: true });
    expect(seen).toEqual(['intent']);
    expect(r.rawStore().listActions('m1')).toMatchObject([
      { toolName: 'deploy', actionClass: 'deploy', target: 'deploy:vercel:app', state: 'done' },
    ]);
    // The hold the tool took (deploy.ts `hold`) is settled with its action, beside the goal's own.
    const holds = r.rawStore().listReservations('m1');
    expect(holds.filter((h) => !h.id.startsWith('goalhold:'))).toMatchObject([{ state: 'spent' }]);
  });

  it('undo of a done deploy reaches the provider rollback port', async () => {
    const { remote, redeployed } = fakeRemote();
    const r = rig({ ports: { deploy: { ...UNUSED, remote: () => remote } } });
    const goal = await goalAt(r, 3);
    await call(r, goal, 'deploy', DEPLOY);
    const [row] = r.rawStore().listActions('m1');
    const undone = await r.rt.undoAction(row?.id ?? '', 'cli');
    expect(undone).toMatchObject({ ok: true });
    expect(redeployed).toEqual([['app', 'art-1']]);
  });

  it('with no deploy port bound (production) deploy refuses and records nothing', async () => {
    const r = rig();
    const goal = await goalAt(r, 3);
    const vercel = await call(r, goal, 'deploy', DEPLOY);
    expect(vercel.result).toMatchObject({
      ok: false,
      error: expect.stringContaining('no_deploy_credential'),
    });
    const local = await call(r, goal, 'deploy', {
      target: 'local',
      compose: 'docker-compose.yml',
      port: 3000,
    });
    expect(local.result).toMatchObject({
      ok: false,
      error: expect.stringContaining('no_docker_host'),
    });
    expect(r.rawStore().listActions('m1')).toEqual([]);
  });
});

describe('a level 1 mission is refused pr_merge and deploy', () => {
  it('the grant gate answers above_level, and the tools refuse the same way when called around it', async () => {
    let deployed = 0;
    const { remote } = fakeRemote(() => {
      deployed += 1;
    });
    const r = rig({ ports: { deploy: { ...UNUSED, remote: () => remote } } });
    const goal = await goalAt(r, 1);
    for (const [name, args] of [
      ['pr_merge', MERGE],
      ['deploy', DEPLOY],
      ['rollback', { ...DEPLOY, deploy_action_id: 'x' }],
    ] as const) {
      const { gate, result } = await call(r, goal, name, args);
      expect(gate, name).toMatchObject({ error: expect.stringContaining('above_level') });
      expect(result, name).toMatchObject({
        ok: false,
        error: expect.stringContaining('above_level'),
      });
    }
    expect(deployed).toBe(0);
    expect(r.rawStore().listActions('m1')).toEqual([]);
  });
});

describe('a merge that gets no answer', () => {
  it('leaves the intent open (never failed): pr_merge_unconfirmed, the probe settles it later', async () => {
    const r = rig({
      githubTokens: { tokenFor: async () => 'tok' },
      ports: {
        githubNet: githubWherePutTimesOut(),
        verificationOf: async () => ({ level: 'verified', sha: HEAD }),
      },
    });
    const goal = await goalAt(r, 2);
    // The mission opened this PR itself (`pr_merge` lands only its own).
    await r.rt.act.ledger.run(
      {
        missionId: 'm1',
        actor: 'mission:m1',
        toolName: 'pr_open',
        class: 'pr_open',
        target: 'github:acme/app',
        reversible: true,
        undoRecipe: { repo: 'acme/app', head: 'feat/x', base: 'main' },
        idempotencyKey: 'm1:-:pr_open:seed',
      },
      async () => ({
        result: { number: 7, url: 'https://github.com/acme/app/pull/7', repo: 'acme/app' },
      }),
    );
    const { gate, result } = await call(r, goal, 'pr_merge', MERGE);
    expect(gate).toEqual({});
    expect(result).toMatchObject({
      ok: false,
      error: expect.stringContaining('pr_merge_unconfirmed'),
    });
    const merge = r
      .rawStore()
      .listActions('m1')
      .find((a) => a.actionClass === 'pr_merge');
    expect(merge).toMatchObject({ toolName: 'pr_merge', state: 'intent' });
  });
});

/** Host ports a test never reaches: a vercel deploy runs no docker. */
const UNUSED = {
  composeConfigExec: async () => ({ code: 1, stdout: '', stderr: '' }),
  dockerHostExec: async () => ({ code: 1, stdout: '', stderr: '' }),
  workspaceOf: async () => null,
  readFile: async () => null,
  realpath: async () => null,
};
