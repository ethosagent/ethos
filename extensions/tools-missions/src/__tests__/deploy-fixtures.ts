// Shared fakes for the Task 3.2 / 3.2b tests. tools-missions may not import mission-runner
// (ARCHITECTURE.md layers), so the ledger and the sandbox are structural fakes; the real ledger's
// run/undo contract is pinned by mission-runner's action-ledger.test.ts and, for a deploy undo, by
// packages/wiring/src/__tests__/mission-deploy-undo.test.ts.
import type { ToolContext } from '@ethosagent/types';
import {
  type CanaryPort,
  createDeployTool,
  createRollbackTool,
  type DeployActionRow,
  type DeployBudgetPort,
  type DeployDeps,
  type DeployLedgerPort,
  type DeployRecordInput,
  type DockerExec,
  type RemoteDeployPort,
} from '../deploy';
import { INSPECT_FORMAT } from '../deploy-local';

export const ROOT = '/work/app';
export const COMPOSE = 'docker-compose.yml';
export const PORT = 3000;
export const LOCAL_TARGET = `deploy:local:${PORT}:${COMPOSE}`;

export const composeWith = (service: string): string =>
  `services:\n  web:\n    image: app:1\n${service}`;
export const OK_COMPOSE = composeWith(
  `    ports:\n      - "127.0.0.1:3000:3000"\n    volumes:\n      - ./data:/data\n`,
);

export const ctx = (): ToolContext => ({
  sessionId: 'sess1',
  sessionKey: 'goal:g1:1',
  platform: 'test',
  workingDir: '/work',
  currentTurn: 0,
  messageCount: 0,
  abortSignal: new AbortController().signal,
  emit: () => undefined,
  resultBudgetChars: 80_000,
});

export interface Row {
  id: string;
  input: DeployRecordInput;
  state: 'intent' | 'done' | 'failed';
  result?: unknown;
}

/** One row per key; a repeat key is `skip`; the row is an `intent` while the effect runs. */
export function fakeDeployLedger() {
  const rows: Row[] = [];
  const stateAtEffect: Array<Row['state']> = [];
  const ledger: DeployLedgerPort = {
    async run(input, effect) {
      const dup = rows.find((r) => r.input.idempotencyKey === input.idempotencyKey);
      if (dup) return { status: 'skip', action: { id: dup.id } };
      const row: Row = { id: `act${rows.length + 1}`, input, state: 'intent' };
      rows.push(row);
      stateAtEffect.push(row.state);
      const out = await effect();
      row.state = out.state ?? 'done';
      if (out.result !== undefined) row.result = out.result;
      return { status: 'ran', action: { id: row.id } };
    },
    actions(missionId): DeployActionRow[] {
      return rows
        .filter((r) => r.input.missionId === missionId)
        .map((r) => ({
          id: r.id,
          missionId: r.input.missionId,
          actionClass: r.input.class,
          target: r.input.target,
          state: r.state,
          parentActionId: r.input.parentActionId ?? null,
          undoRecipeJson:
            r.input.undoRecipe === undefined ? null : JSON.stringify(r.input.undoRecipe),
        }));
    },
  };
  return { ledger, rows, stateAtEffect };
}

export interface Container {
  id: string;
  service: string;
  ref: string;
  image: string;
}
export interface DockerWorld {
  containers?: Container[];
  failUp?: boolean;
  failTag?: boolean;
  failPs?: boolean;
}
export const IMG_A = `sha256:${'a'.repeat(64)}`;
export const IMG_B = `sha256:${'b'.repeat(64)}`;
export const PREV: Container = { id: 'a1b2c3d4e5f6', service: 'web', ref: 'app:1', image: IMG_A };

/** A fake `docker` in the box: answers ps/inspect from `world`, records every argv. */
export function fakeDocker(world: DockerWorld = {}) {
  const calls: Array<{ args: string[]; cwd: string; key: string; missionId: string }> = [];
  const exec: DockerExec = async (args, opts) => {
    calls.push({
      args: [...args],
      cwd: opts.cwd,
      key: opts.workspaceKey,
      missionId: opts.missionId,
    });
    const ok = { code: 0, stdout: '', stderr: '' };
    if (args[0] === 'compose') {
      const sub = args[3];
      if (sub === 'ps') {
        if (world.failPs) return { code: 1, stdout: '', stderr: 'no docker' };
        return { ...ok, stdout: (world.containers ?? []).map((c) => c.id).join('\n') };
      }
      if (sub === 'up') return world.failUp ? { code: 1, stdout: '', stderr: 'port busy' } : ok;
      return ok;
    }
    if (args[0] === 'inspect') {
      const fmt = args[2];
      if (fmt !== INSPECT_FORMAT) return { code: 1, stdout: '', stderr: 'bad format' };
      const ids = args.slice(3);
      const lines = (world.containers ?? [])
        .filter((c) => ids.includes(c.id))
        .map((c) => `${c.service}\t${c.ref}\t${c.image}`);
      return { ...ok, stdout: lines.join('\n') };
    }
    if (args[0] === 'tag')
      return world.failTag ? { code: 1, stdout: '', stderr: 'no such image' } : ok;
    return { code: 127, stdout: '', stderr: 'unexpected' };
  };
  const cmds = () => calls.map((c) => c.args.join(' '));
  return { exec, calls, cmds };
}

export interface SetupOpts {
  level?: number;
  world?: DockerWorld;
  files?: Record<string, string>;
  remote?: RemoteDeployPort | null;
  canary?: CanaryPort;
  budget?: DeployBudgetPort;
}

export function deploySetup(o: SetupOpts = {}) {
  const l = fakeDeployLedger();
  const docker = fakeDocker(o.world);
  const files: Record<string, string> = { [`${ROOT}/${COMPOSE}`]: OK_COMPOSE, ...o.files };
  const remote = o.remote ?? null;
  const deps: DeployDeps = {
    ledger: l.ledger,
    resolveMission: () => ({ missionId: 'm1', goalId: 'g1' }),
    levelOf: async () => o.level ?? 3,
    exec: docker.exec,
    workspaceOf: () => ({ root: ROOT, key: 'goal:g1' }),
    readFile: async (path) => files[path] ?? null,
    ...(remote !== null ? { remote: () => remote } : {}),
    ...(o.canary ? { canary: o.canary } : {}),
    ...(o.budget ? { budget: o.budget } : {}),
  };
  return {
    ...l,
    ...docker,
    files,
    deps,
    deploy: createDeployTool(deps),
    rollback: createRollbackTool(deps),
  };
}

export const LOCAL_ARGS = { target: 'local', compose: COMPOSE, port: PORT };
