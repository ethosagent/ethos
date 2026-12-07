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
  createDeployTool,
  createDeployUndoPort,
  type DeployDeps,
  type DockerExec,
} from '@ethosagent/tools-missions';
import type { ToolContext } from '@ethosagent/types';
import { describe, expect, it } from 'vitest';

const ROOT = '/work/app';
const IMG = `sha256:${'a'.repeat(64)}`;
const COMPOSE = 'services:\n  web:\n    image: app:1\n    ports:\n      - "127.0.0.1:3000:3000"\n';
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
  const exec: DockerExec = async (args) => {
    cmds.push(args.join(' '));
    if (args[3] === 'ps') return { code: 0, stdout: 'a1b2c3d4e5f6\n', stderr: '' };
    if (args[0] === 'inspect') {
      return { code: 0, stdout: `web\tapp:1\t${IMG}\n`, stderr: '' };
    }
    return { code: 0, stdout: '', stderr: '' };
  };
  const ports = {
    exec,
    workspaceOf: () => ({ root: ROOT, key: 'goal:g1' }),
    readFile: async () => COMPOSE,
  };
  const lstore = createMissionLedgerView(store);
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
  return { store, ledger, cmds, deploy: createDeployTool(deps) };
}

describe('undo of a deploy action', () => {
  it('runs the rollback as a new `undo` action whose parent is the deploy, restoring the recorded image', async () => {
    const r = rig();
    const out = await r.deploy.execute(
      { target: 'local', compose: 'docker-compose.yml', port: 3000 },
      ctx,
    );
    expect(out).toMatchObject({ ok: true });
    const [deploy] = r.store.listActions('m1');
    expect(deploy).toMatchObject({ actionClass: 'deploy', state: 'done', reversible: true });
    const before = r.cmds.length;

    const undone = await r.ledger.undo(deploy?.id ?? '', 'cli');
    expect(undone).toMatchObject({ ok: true });
    expect(r.cmds.slice(before)).toEqual([
      `tag ${IMG} app:1`,
      `compose -f ${ROOT}/docker-compose.yml up -d --no-build --pull never`,
    ]);
    const rows = r.store.listActions('m1');
    expect(rows.map((a) => a.actionClass)).toEqual(['deploy', 'undo']);
    expect(rows[1]).toMatchObject({ parentActionId: deploy?.id, state: 'done' });
    expect(rows[0]?.state).toBe('undone');
  });

  it('an undo whose restore is refused settles failed and marks the deploy undo_failed', async () => {
    const r = rig();
    await r.deploy.execute({ target: 'local', compose: 'docker-compose.yml', port: 3000 }, ctx);
    const [deploy] = r.store.listActions('m1');
    // the port reads the compose file again: a file edited to a privileged one is refused
    const bad = new MissionActionLedger({
      store: createMissionLedgerView(r.store),
      audit: new MissionAudit(createMissionAuditView(r.store), {
        newId: () => `bad${Math.random()}`,
      }),
      undoPorts: {
        deploy: createDeployUndoPort({
          exec: async () => ({ code: 0, stdout: '', stderr: '' }),
          workspaceOf: () => ({ root: ROOT, key: 'goal:g1' }),
          readFile: async () => `${COMPOSE}    privileged: true\n`,
        }),
      },
      guard: async () => ({ ok: true }),
    });
    const undone = await bad.undo(deploy?.id ?? '', 'cli');
    expect(undone).toMatchObject({ ok: false, code: 'undo_failed' });
    expect(r.store.listActions('m1')[1]).toMatchObject({ actionClass: 'undo', state: 'failed' });
  });
});
