// ---------------------------------------------------------------------------
// Desktop eval rig (plan 08 Task 8.2). `ethos eval desktop` needs a desktop session manager started in
// eval mode (`desktopd --eval`), the `desktop_*` tools bound to THAT manager, a step store for the metrics
// and the eval environment (extensions/eval-harness/src/desktop) over all of it. The apps layer may not
// import extensions, so the composition lives here; apps/ethos/src/commands/eval-desktop-rig.ts calls it
// with the agent loop it built (built with `desktop.enabled: false`, because composeDesktop's manager has
// no `--eval` and is not reachable from a command).
//
// A flagged call is refused, not asked about: an eval has no human, the same stance as
// `wireTerminalApprovalGate`'s non-interactive mode. Pinned by packages/wiring/src/__tests__/eval-desktop.test.ts
// (fake host) and the docker IT extensions/eval-harness/src/desktop/__tests__/it/environment.it.test.ts.
// ---------------------------------------------------------------------------

import { join } from 'node:path';
import { resolveDesktop } from '@ethosagent/config';
import type { AgentLoop } from '@ethosagent/core';
import {
  createDesktopEvalRunner,
  type DesktopEvalPort,
  type DesktopEvalRunner,
  type EvalStepRow,
} from '@ethosagent/eval-harness';
import { SqliteDesktopSteps } from '@ethosagent/session-sqlite';
import {
  createDesktopRecorder,
  createDesktopRiskClassifier,
  createDesktopSessionManager,
  createDesktopTools,
  type DesktopHost,
} from '@ethosagent/tools-desktop';
import type { Logger, Storage, Tool } from '@ethosagent/types';
import { createDockerDesktopHost } from './desktop-docker-process';

export {
  buildReport,
  type DesktopEvalRunner,
  type DesktopReport,
  type DesktopTask,
  type DesktopTaskResult,
  formatReport,
  loadDesktopTasks,
  metricsJsonl,
  runDesktopSuite,
} from '@ethosagent/eval-harness';

/** Matches the schema ceiling for a task's `maxSteps`; the per-task limit is enforced by the environment. */
const MANAGER_STEP_CEILING = 200;

export interface DesktopEvalRigDeps {
  /** The loop the tasks run on. Its tool registry gets the desktop tools registered. */
  loop: Pick<AgentLoop, 'run' | 'hooks'>;
  tools: { register(tool: Tool): void };
  /** `EthosConfig.desktop`, unresolved: resolution, limits, settle and frame recording come from it. */
  desktop: Parameters<typeof resolveDesktop>[0];
  /** Digest-pinned eval image (`ethos desktop build-image --variant eval`). */
  image: string;
  dataDir: string;
  storage: Storage;
  log: Logger;
  readFixture(src: string): Promise<Uint8Array>;
  personalityId?: string;
  /** Test seam: replaces `DockerDesktopHost`. */
  host?: DesktopHost;
}

export interface DesktopEvalRig {
  runner: DesktopEvalRunner;
  /** Unregisters the approval hook, stops every container and closes the step store. */
  close(): Promise<void>;
}

export async function createDesktopEvalRig(deps: DesktopEvalRigDeps): Promise<DesktopEvalRig> {
  const cfg = resolveDesktop(deps.desktop);
  // A dedicated step store, wiped at start, so rows of an earlier eval run never mix with this one.
  const steps = new SqliteDesktopSteps(join(deps.dataDir, 'eval-desktop.db'));
  await steps.prune(Date.now() + 1);
  const recorder = createDesktopRecorder({
    store: steps,
    storage: deps.storage,
    rootDir: deps.dataDir,
    frames: cfg.recording.frames,
    logger: deps.log,
  });
  const manager = createDesktopSessionManager({
    host: deps.host ?? createDockerDesktopHost({ dockerBin: 'docker', logger: deps.log }),
    image: deps.image,
    variant: 'eval',
    eval: true,
    resolution: cfg.resolution,
    network: 'none',
    limits: cfg.limits,
    idleTimeoutMin: cfg.idleTimeoutMin,
    maxStepsPerRun: MANAGER_STEP_CEILING,
    maxRunMinutes: 60,
    takeoverWaitMs: cfg.takeover.waitMs,
    logger: deps.log,
  });
  for (const tool of createDesktopTools({
    manager,
    recorder,
    storage: deps.storage,
    logger: deps.log,
    settle: cfg.settle,
  })) {
    deps.tools.register(tool);
  }
  // A run ends at `agent_done`; the next desktop call of the session starts run N+1 (as composeDesktop does).
  deps.loop.hooks.registerVoid('agent_done', async (payload) => {
    manager.endRun(payload.sessionId);
  });

  const port: DesktopEvalPort = {
    network: 'none',
    request: (key, op) => manager.runAgentOp(key, (ops) => ops.request(op)),
    async steps(key): Promise<EvalStepRow[]> {
      return (await recorder.listSteps(key)).map((r) => ({
        actor: r.actor,
        tool: r.tool,
        effect: r.effect,
        approval: r.approval,
        guarded: r.guarded,
      }));
    },
    stop: (key) => manager.stopSession(key),
  };
  const runner = createDesktopEvalRunner({
    loop: deps.loop,
    port,
    readFixture: deps.readFixture,
    approvalProbe: createDesktopRiskClassifier(manager),
    denyFlagged: true,
    ...(deps.personalityId ? { personalityId: deps.personalityId } : {}),
  });
  return {
    runner,
    async close() {
      runner.dispose();
      await manager.disposeAll();
      steps.close();
    },
  };
}
