// Task 3.1/3.2 wiring: `buildActParts` binds the undo ports and the probe of `pr_merge`, `deploy` and
// `rollback`. The real `MissionActionLedger` (run, undo, reconcile) runs the real tools and ports;
// only GitHub (a fake `fetch` under the real `safeFetch`) and the deploy provider are at the edge.

import {
  createPrMergeTool,
  type DeployDeps,
  type PrNetSeams,
  type RemoteDeployPort,
} from '@ethosagent/tools-missions';
import type { Constitution, MissionCharter, ToolContext } from '@ethosagent/types';
import { describe, expect, it } from 'vitest';
import {
  input,
  LEASE,
  ledgerSetup,
} from '../../../../extensions/mission-runner/src/__tests__/ledger-fixtures';
import { createMissionStateMachine } from '../../../../extensions/mission-runner/src/state-machine';
import {
  createMissionLedgerView,
  createMissionStoreView,
} from '../../../../extensions/mission-runner/src/store-view';
import { buildActParts } from '../compose-missions-act';
import type { MissionHostPorts } from '../mission-act-wiring';

const HEAD = 'a'.repeat(40);
const BASE_SHA = 'c'.repeat(40);
const MERGE_SHA = 'b'.repeat(40);
const json = (status: number, body: unknown): Response =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

interface World {
  /** The merge PUT never answers (a timeout). */
  putTimesOut: boolean;
  merged: boolean;
  state: 'open' | 'closed';
  /** Status of the PR read (200 unless a 5xx is being simulated). */
  prStatus: number;
}
function fakeGithub(w: World) {
  const calls: Array<{ method: string; path: string; body: unknown }> = [];
  const fetchImpl = (async (url: string | URL | Request, init?: RequestInit) => {
    const u = new URL(String(url));
    const method = init?.method ?? 'GET';
    const body = typeof init?.body === 'string' ? JSON.parse(init.body) : undefined;
    calls.push({ method, path: u.pathname, body });
    if (method === 'GET' && u.pathname === '/repos/acme/app/pulls/7') {
      if (w.prStatus !== 200) return json(w.prStatus, {});
      return json(200, {
        node_id: 'PR_node7',
        state: w.merged ? 'closed' : w.state,
        merged: w.merged,
        draft: false,
        mergeable_state: 'clean',
        head: { sha: HEAD },
        base: { ref: 'main', sha: BASE_SHA },
      });
    }
    if (u.pathname.endsWith('/status')) return json(200, { state: 'success', total_count: 1 });
    if (u.pathname.endsWith('/check-runs')) return json(200, { total_count: 0, check_runs: [] });
    if (u.pathname.endsWith('/check-suites'))
      return json(200, { total_count: 0, check_suites: [] });
    if (method === 'PUT' && u.pathname === '/repos/acme/app/pulls/7/merge') {
      if (w.putTimesOut) throw new TypeError('fetch failed: timeout');
      return json(200, { merged: true, sha: MERGE_SHA });
    }
    if (method === 'POST' && u.pathname === '/graphql') {
      return json(200, {
        data: {
          revertPullRequest: { revertPullRequest: { url: 'https://github.com/acme/app/pull/9' } },
        },
      });
    }
    return json(404, {});
  }) as typeof fetch;
  const net: PrNetSeams = { fetchImpl, resolveHost: async () => ['140.82.112.3'] };
  return { calls, net };
}

function parts(ports: MissionHostPorts = {}) {
  const r = ledgerSetup();
  const { machine } = createMissionStateMachine({ store: r.store, audit: r.audit });
  machine.transition('m1', { state: 'active', expectedCharterSha256: 'a'.repeat(64) }, 'web:admin');
  const act = buildActParts({
    store: createMissionLedgerView(r.store),
    view: createMissionStoreView(r.store),
    audit: r.audit,
    machine,
    charters: {
      load: async () =>
        ({
          level: 3,
          mode: 'standard',
          workspace: { provider: 'e2b' },
          grant: { spend: { usd_per_day: 50 } },
          stop: { ends_on: '2999-01-01' },
        }) as unknown as MissionCharter,
    } as never,
    posture: async () => ({ ok: true }),
    constitution: async (): Promise<Constitution> => ({
      missions: { enabled: true, maxLevel: 4, maxUsdPerDay: 100 },
    }),
    defaultSandboxProvider: async () => undefined,
    briefs: {} as never,
    goals: {} as never,
    estimateUsd: () => 1,
    onStale: () => {},
    tokens: { tokenFor: async () => 'tok' },
    gitExec: undefined,
    ports,
    now: () => new Date(r.clock.t),
  });
  return { r, act };
}

const ctx = {} as ToolContext;
const mergeRecipe = { op: 'revert_pr', repo: 'acme/app', number: 7, headSha: HEAD, base: 'main' };

function mergeTool(act: ReturnType<typeof parts>['act'], net: PrNetSeams) {
  return createPrMergeTool({
    ledger: act.ledger,
    tokens: { tokenFor: async () => 'tok' },
    resolveMission: () => ({ missionId: 'm1', goalId: 'g1' }),
    levelOf: async () => 2,
    verificationOf: async () => ({ level: 'verified', sha: HEAD }),
    ownPr: async () => true,
    net,
  });
}

describe('pr_merge: a timeout leaves the intent open and the probe settles it', () => {
  const world = (over: Partial<World> = {}): World => ({
    putTimesOut: true,
    merged: false,
    state: 'open',
    prStatus: 200,
    ...over,
  });

  it('a merge PUT that never answers is not settled failed; reconcile reads the PR and settles done', async () => {
    const w = world();
    const gh = fakeGithub(w);
    const { r, act } = parts({ githubNet: gh.net });
    const out = await mergeTool(act, gh.net).execute({ repo: 'acme/app', number: 7 }, ctx);
    expect(out).toMatchObject({
      ok: false,
      error: expect.stringContaining('pr_merge_unconfirmed'),
    });
    const [row] = r.store.listActions('m1');
    expect(row).toMatchObject({ actionClass: 'pr_merge', state: 'intent' });
    // The merge did land on GitHub's side; the probe sees it.
    w.merged = true;
    r.clock.t += LEASE + 60_000;
    const rec = await act.ledger.reconcile();
    expect(rec.map((o) => o.id)).toEqual([row?.id]);
    expect(r.store.getAction(row?.id ?? '')?.state).toBe('done');
  });

  it('a PR that is still open and unmerged settles failed; a 5xx read stays unknown (open)', async () => {
    const w = world();
    const gh = fakeGithub(w);
    const { r, act } = parts({ githubNet: gh.net });
    await mergeTool(act, gh.net).execute({ repo: 'acme/app', number: 7 }, ctx);
    const row = r.store.listActions('m1')[0];
    w.prStatus = 502;
    r.clock.t += LEASE + 60_000;
    await act.ledger.reconcile();
    expect(r.store.getAction(row?.id ?? '')?.state).toBe('intent');
    w.prStatus = 200;
    r.clock.t += LEASE + 60_000;
    await act.ledger.reconcile();
    expect(r.store.getAction(row?.id ?? '')?.state).toBe('failed');
  });
});

describe('pr_merge undo opens a revert PR (GraphQL revertPullRequest); it never merges one', () => {
  const mergeRow = () =>
    input({
      toolName: 'pr_merge',
      class: 'pr_merge',
      target: 'github:acme/app',
      undoRecipe: mergeRecipe,
      idempotencyKey: 'm1:g1:pr_merge:github:acme/app#7',
    });

  it('ledger.undo of a done pr_merge posts the mutation for the merged PR, not no_undo_port', async () => {
    const gh = fakeGithub({ putTimesOut: false, merged: true, state: 'closed', prStatus: 200 });
    const { r, act } = parts({ githubNet: gh.net });
    const run = await act.ledger.run(mergeRow(), async () => ({ result: { number: 7 } }));
    if (run.status !== 'ran') throw new Error(`not ran: ${run.status}`);
    const out = await act.ledger.undo(run.action.id, 'web:admin');
    expect(out.ok).toBe(true);
    const post = gh.calls.find((c) => c.method === 'POST');
    expect(post?.path).toBe('/graphql');
    expect(JSON.stringify(post?.body)).toContain('PR_node7');
    expect(gh.calls.some((c) => c.method === 'PUT')).toBe(false);
    expect(r.store.getAction(run.action.id)?.state).toBe('undone');
  });

  it('an undo of a PR that is not merged runs nothing and leaves the merge done', async () => {
    const gh = fakeGithub({ putTimesOut: false, merged: false, state: 'open', prStatus: 200 });
    const { r, act } = parts({ githubNet: gh.net });
    const run = await act.ledger.run(mergeRow(), async () => ({ result: {} }));
    if (run.status !== 'ran') throw new Error(`not ran: ${run.status}`);
    const out = await act.ledger.undo(run.action.id, 'web:admin');
    expect(out.ok).toBe(false);
    expect(gh.calls.some((c) => c.method === 'POST')).toBe(false);
    expect(r.store.getAction(run.action.id)?.state).toBe('done');
  });
});

describe('deploy undo is the rollback', () => {
  const deployRow = (over: Record<string, unknown> = {}) =>
    input({
      toolName: 'deploy',
      class: 'deploy',
      target: 'deploy:vercel:app',
      undoRecipe: { kind: 'vercel', project: 'app', previousArtifactId: 'art-1' },
      idempotencyKey: 'm1:g1:deploy:deploy:vercel:app#0',
      ...over,
    });
  const unusedExec: DeployDeps['dockerHostExec'] = async () => {
    throw new Error('docker must not run');
  };

  it('ledger.undo of a done vercel deploy redeploys the recorded artifact through the provider port', async () => {
    const redeployed: Array<[string, string]> = [];
    const remote: RemoteDeployPort = {
      previousArtifact: async () => 'art-1',
      deploy: async () => ({ artifactId: 'art-2' }),
      redeploy: async (project, id) => {
        redeployed.push([project, id]);
        return true;
      },
    };
    const { r, act } = parts({
      deploy: {
        composeConfigExec: unusedExec,
        dockerHostExec: unusedExec,
        workspaceOf: async () => null,
        readFile: async () => null,
        realpath: async () => null,
        remote: () => remote,
      },
    });
    const run = await act.ledger.run(deployRow(), async () => ({
      result: { artifactId: 'art-2' },
    }));
    if (run.status !== 'ran') throw new Error(`not ran: ${run.status}`);
    const out = await act.ledger.undo(run.action.id, 'web:admin');
    expect(out.ok).toBe(true);
    expect(redeployed).toEqual([['app', 'art-1']]);
    expect(r.store.getAction(run.action.id)?.state).toBe('undone');
  });

  it('with no deploy ports bound the undo fails closed (no_deploy_credential), not no_undo_port', async () => {
    const { r, act } = parts();
    const run = await act.ledger.run(deployRow(), async () => ({ result: {} }));
    if (run.status !== 'ran') throw new Error(`not ran: ${run.status}`);
    const out = await act.ledger.undo(run.action.id, 'web:admin');
    expect(out).not.toMatchObject({ code: 'no_undo_port' });
    expect(out.ok).toBe(false);
    const undoRow = r.store.listActions('m1').find((a) => a.actionClass === 'undo');
    expect(undoRow?.resultJson).toContain('no_deploy_credential');
    expect(r.store.getAction(run.action.id)?.state).toBe('done');
  });

  it('a local deploy with no docker host bound is refused before anything runs (no_docker_host)', async () => {
    const { r, act } = parts();
    const run = await act.ledger.run(
      deployRow({
        target: 'deploy:local:3000:docker-compose.yml',
        undoRecipe: {
          kind: 'local',
          compose: 'docker-compose.yml',
          port: 3000,
          previousArtifactId: null,
          previousImages: [],
          images: { web: 'app:1' },
          config: '{}',
          previousConfig: null,
        },
        idempotencyKey: 'm1:g1:deploy:local#0',
      }),
      async () => ({ result: {} }),
    );
    if (run.status !== 'ran') throw new Error(`not ran: ${run.status}`);
    const out = await act.ledger.undo(run.action.id, 'web:admin');
    expect(out.ok).toBe(false);
    const undoRow = r.store.listActions('m1').find((a) => a.actionClass === 'undo');
    expect(undoRow?.resultJson).toContain('no_docker_host');
    expect(r.store.getAction(run.action.id)?.state).toBe('done');
  });
});
