// Task 3.2b: an undo of a deploy action runs that rollback as a NEW action. The real
// `MissionActionLedger` (its `undo`) calls the real `createDeployUndoPort`; only docker and the
// compose file are fakes. The CLI surface (`ethos missions undo`) is Task 3.4.
import {
  createMissionAuditView,
  createMissionLedgerView,
  MissionActionLedger,
  MissionAudit,
} from '@ethosagent/mission-runner';
import { SQLiteMissionStore } from '@ethosagent/mission-store';
import {
  type ComposeConfigExec,
  createDeployTool,
  createDeployUndoPort,
  type DeployDeps,
  type DockerHostExec,
} from '@ethosagent/tools-missions';
import type { ToolContext } from '@ethosagent/types';
import { describe, expect, it } from 'vitest';

const ROOT = '/work/app';
const IMG = `sha256:${'a'.repeat(64)}`;
const COMPOSE = 'services:\n  web:\n    image: app:1\n    ports:\n      - "127.0.0.1:3000:3000"\n';
const ARGS = { target: 'local', compose: 'docker-compose.yml', port: 3000 };
const ctx = {
  sessionId: 's1',
  sessionKey: 'goal:g1:1',
  platform: 'test',
  workingDir: '/work',
  currentTurn: 0,
  messageCount: 0,
  abortSignal: new AbortController().signal,
  emit: () => undefined,
  resultBudgetChars: 80_000,
} as ToolContext;

/** What `docker compose -p <project> config --format json` prints for `COMPOSE`. */
const resolved = (project: string, service: Record<string, unknown> = {}) =>
  JSON.stringify({
    name: project,
    networks: { default: { name: `${project}_default`, ipam: {} } },
    services: {
      web: {
        image: 'app:1',
        networks: { default: null },
        ports: [
          {
            mode: 'ingress',
            host_ip: '127.0.0.1',
            target: 3000,
            published: '3000',
            protocol: 'tcp',
          },
        ],
        ...service,
      },
    },
  });

function rig() {
  const store = new SQLiteMissionStore(':memory:');
  store.insertMission({
    id: 'm1',
    personalityId: 'engineer',
    title: 'm1',
    charterPath: 'missions/m1/charter.yaml',
    charterSha256: 'a'.repeat(64),
    level: 1,
    mode: 'standard',
    traceId: 'trace-m1',
  });
  const cmds: string[] = [];
  const world: { service: Record<string, unknown>; configDown: boolean } = {
    service: {},
    configDown: false,
  };
  let project = '';
  const exec: DockerHostExec & ComposeConfigExec = async (args) => {
    if (args[0] === 'compose') project = args[2] ?? '';
    // the fixed project and the empty env file are the same in every compose call
    cmds.push(args.join(' ').replace(`compose -p ${project} --env-file /dev/null `, 'compose '));
    if (args[9] === 'config') {
      // a transient failure before anything ran: the box cannot reach docker
      if (world.configDown) return { code: 126, stdout: '', stderr: 'docker_unavailable' };
      return { code: 0, stdout: resolved(project, world.service), stderr: '' };
    }
    if (args[9] === 'ps') return { code: 0, stdout: 'a1b2c3d4e5f6\n', stderr: '' };
    if (args[0] === 'inspect') {
      return { code: 0, stdout: `${project}\tweb\tapp:1\t${IMG}\n`, stderr: '' };
    }
    if (args[0] === 'image') return { code: 1, stdout: '', stderr: 'no such image' };
    return { code: 0, stdout: '', stderr: '' };
  };
  const lstore = createMissionLedgerView(store);
  const ports = {
    composeConfigExec: exec,
    dockerHostExec: exec,
    workspaceOf: () => ({ root: ROOT, key: 'goal:g1', egressBlocked: false }),
    readFile: async () => COMPOSE,
    realpath: async (path: string) => path,
    actions: (m: string) => lstore.listActions(m),
  };
  let n = 0;
  const ledger = new MissionActionLedger({
    store: lstore,
    audit: new MissionAudit(createMissionAuditView(store), { newId: () => `ev${++n}` }),
    undoPorts: { deploy: createDeployUndoPort(ports) },
    guard: async () => ({ ok: true }),
  });
  const deps: DeployDeps = {
    ...ports,
    ledger: { run: (i, e) => ledger.run(i, e), actions: (m) => lstore.listActions(m) },
    resolveMission: () => ({ missionId: 'm1', goalId: 'g1' }),
    levelOf: async () => 3,
  };
  return { store, ledger, cmds, world, deploy: createDeployTool(deps) };
}

const UP = `compose --project-directory ${ROOT} -f - up -d --no-build --pull never`;
const CONFIG = `compose --project-directory ${ROOT} -f ${ROOT}/docker-compose.yml config --no-env-resolution --format json`;

describe('undo of a deploy action', () => {
  it('runs the rollback as a new `undo` action whose parent is the deploy, restoring the recorded image', async () => {
    const r = rig();
    expect(await r.deploy.execute(ARGS, ctx)).toMatchObject({ ok: true });
    const [deploy] = r.store.listActions('m1');
    expect(deploy).toMatchObject({ actionClass: 'deploy', state: 'done', reversible: true });
    const before = r.cmds.length;

    const undone = await r.ledger.undo(deploy?.id ?? '', 'cli');
    expect(undone).toMatchObject({ ok: true });
    expect(r.cmds.slice(before)).toEqual([
      CONFIG,
      'image inspect --format {{.Id}} app:1',
      `tag ${IMG} app:1`,
      UP,
    ]);
    const rows = r.store.listActions('m1');
    expect(rows.map((a) => a.actionClass)).toEqual(['deploy', 'undo']);
    expect(rows[1]).toMatchObject({ parentActionId: deploy?.id, state: 'done' });
    expect(rows[0]?.state).toBe('undone');
  });

  it('an undo whose restore is refused settles failed and leaves the deploy done, so it can be undone once the file is fixed', async () => {
    const r = rig();
    await r.deploy.execute(ARGS, ctx);
    const [deploy] = r.store.listActions('m1');
    // the port resolves the compose file again: one edited to a privileged one is refused
    r.world.service = { privileged: true };
    const before = r.cmds.length;
    const undone = await r.ledger.undo(deploy?.id ?? '', 'cli');
    expect(undone).toMatchObject({ ok: false, code: 'undo_failed' });
    expect(r.cmds.slice(before)).toEqual([CONFIG]);
    expect(r.store.listActions('m1')[1]).toMatchObject({ actionClass: 'undo', state: 'failed' });
    expect(r.store.listActions('m1')[0]).toMatchObject({ state: 'done' });

    r.world.service = {};
    expect(await r.ledger.undo(deploy?.id ?? '', 'cli')).toMatchObject({ ok: true });
    expect(r.store.listActions('m1')[0]).toMatchObject({ state: 'undone' });
  });

  it('a transient pre-effect failure leaves the deploy done and still rollback-able', async () => {
    const r = rig();
    await r.deploy.execute(ARGS, ctx);
    const [deploy] = r.store.listActions('m1');
    r.world.configDown = true; // docker unreachable before any command that changes anything
    const before = r.cmds.length;
    expect(await r.ledger.undo(deploy?.id ?? '', 'cli')).toMatchObject({
      ok: false,
      code: 'undo_failed',
    });
    expect(r.cmds.slice(before)).toEqual([CONFIG]);
    expect(r.store.listActions('m1')[0]).toMatchObject({ state: 'done' });

    r.world.configDown = false;
    expect(await r.ledger.undo(deploy?.id ?? '', 'cli')).toMatchObject({ ok: true });
    expect(r.store.listActions('m1')[0]).toMatchObject({ state: 'undone' });
  });

  it('an undo of the older of two deploys restores nothing: only the newest may be undone (S2)', async () => {
    const r = rig();
    await r.deploy.execute(ARGS, ctx);
    await r.deploy.execute(ARGS, ctx);
    const [first, second] = r.store.listActions('m1');
    expect([first?.state, second?.state]).toEqual(['done', 'done']);
    const before = r.cmds.length;

    expect(await r.ledger.undo(first?.id ?? '', 'cli')).toMatchObject({
      ok: false,
      code: 'undo_failed',
    });
    expect(r.cmds.slice(before)).toEqual([]);
    expect(r.store.listActions('m1')[2]).toMatchObject({ actionClass: 'undo', state: 'failed' });
    // a refused stale undo does not mark the deploy undo_failed
    expect(r.store.listActions('m1')[0]).toMatchObject({ state: 'done' });

    expect(await r.ledger.undo(second?.id ?? '', 'cli')).toMatchObject({ ok: true });
    expect(r.cmds.at(-1)).toBe(UP);
  });
});
