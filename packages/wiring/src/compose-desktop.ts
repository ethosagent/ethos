// ---------------------------------------------------------------------------
// Desktop computer use composition (plan 08 Task 3.4). Builds, once per composition
// root, the session manager, the recorder, the `desktop_*` tools and the risk
// classifier, only when `desktop.enabled`. tools-desktop and session-sqlite never
// import each other: the sqlite step store is handed to the recorder here, and
// `tsc` checks that it matches `DesktopStepStore`.
//
// Pinned by packages/wiring/src/__tests__/compose-desktop.test.ts.
// ---------------------------------------------------------------------------

import { join } from 'node:path';
import { resolveDesktop } from '@ethosagent/config';
import type { ClarifyBridge } from '@ethosagent/core';
import type { NetworkPolicy } from '@ethosagent/safety-network';
import { SqliteDesktopSteps } from '@ethosagent/session-sqlite';
import {
  createDesktopRecorder,
  createDesktopRiskClassifier,
  createDesktopSessionManager,
  createDesktopTools,
  type DesktopHost,
  type DesktopSessionManager,
  type DesktopViewRegistry,
} from '@ethosagent/tools-desktop';
import type { HookRegistry, Logger, PersonalityRegistry, Storage, Tool } from '@ethosagent/types';
import type { DangerPredicate } from './danger-predicate';
import { createDockerDesktopHost } from './desktop-docker-process';
import type { DisposerStack } from './disposer-stack';

export interface ComposeDesktopDeps {
  /** `EthosConfig.desktop`, unresolved. */
  desktop: Parameters<typeof resolveDesktop>[0];
  dataDir: string;
  storage: Storage;
  hooks: HookRegistry;
  /** Where a session's `safety.network` policy comes from (proxy mode). */
  personalities: PersonalityRegistry;
  /** The deployment's active personality, for a session that has not reported one. */
  activePersonalityId: string | undefined;
  disposers: DisposerStack;
  log: Logger;
  /** `infra.sandbox.isAvailable()`: whether a Docker daemon answered at start-up. */
  dockerAvailable: boolean;
  /** Registers `desktop_request_takeover` (a clarify of kind `desktop_takeover`) when present. */
  clarifyBridge?: ClarifyBridge;
  /** Test seam: replaces `DockerDesktopHost`. */
  host?: DesktopHost;
  now?: () => number;
}

export interface DesktopComposition {
  tools: Tool[];
  manager: DesktopSessionManager;
  /**
   * What web-api's live view and `desktop.*` RPCs talk to (plan 08 D18): the manager's own
   * registry, so the lane and the agent tools share one lock owner.
   */
  viewRegistry: DesktopViewRegistry;
  /** The risk classifier for `createDangerPredicate({ riskClassifiers })`. */
  riskClassifier: DangerPredicate;
  /** `desktop.context.*`, for `AgentLoopConfig.options.runImageWindow`. */
  runImageWindow: { keep: number; ceiling: number };
}

const DAY_MS = 86_400_000;
const HOUR_MS = 3_600_000;

/** `deny: ['*']` matches every host (packages/safety/network/src/policy.ts, `hostnameMatches`). */
const DENY_ALL_NETWORK: NetworkPolicy = { deny: ['*'] };

/** Undefined when the desktop is off or has no image, so nothing is registered and nothing is built. */
export function composeDesktop(deps: ComposeDesktopDeps): DesktopComposition | undefined {
  const cfg = resolveDesktop(deps.desktop);
  if (!cfg.enabled || !cfg.image) return undefined;
  const now = deps.now ?? Date.now;

  const steps = new SqliteDesktopSteps(join(deps.dataDir, 'sessions.db'));
  deps.disposers.push('sessions.db (desktop steps)', () => steps.close());
  const recorder = createDesktopRecorder({
    store: steps,
    storage: deps.storage,
    rootDir: deps.dataDir,
    frames: cfg.recording.frames,
    logger: deps.log,
    now,
  });

  // Proxy mode (D15): the personality running the session decides which hosts the desktop may reach,
  // by the same `safety.network` policy `browse_url` uses. Learned from `session_start`, like the
  // approval seams do.
  const personalityBySession = new Map<string, string>();
  deps.hooks.registerVoid('session_start', async (payload) => {
    if (payload.personalityId) personalityBySession.set(payload.sessionId, payload.personalityId);
  });
  const policyFor = (sessionId: string) => {
    const id = personalityBySession.get(sessionId) ?? deps.activePersonalityId;
    const policy = (id ? deps.personalities.get(id) : undefined)?.safety?.network;
    // Fail closed (DSK-003): `validateUrl` treats a policy with no `allow` as "every public host", so
    // without an explicit allow list the desktop gets no egress at all. An allow list is the
    // personality's `safety.network.allow`; `deny` and `allow_private_urls` ride along unchanged.
    return policy?.allow && policy.allow.length > 0 ? policy : DENY_ALL_NETWORK;
  };
  // Refusals become `system` rows so a replay shows what the desktop tried to reach.
  const recordEgress = (
    sessionId: string,
    d: { host: string; port: number; allowed: boolean; reason?: string },
  ): void => {
    if (d.allowed || !manager) return;
    const ref = manager.nextSystemStep(sessionId);
    recorder
      .appendStep({
        sessionId,
        runSeq: ref.runSeq,
        step: ref.step,
        actor: 'system',
        tool: 'proxy_refused',
        args: { host: d.host, port: d.port },
        effect: 'none',
        guarded: manager.isGuarded(sessionId),
        note: d.reason ?? 'refused',
      })
      .catch((err: unknown) =>
        deps.log.warn('desktop egress recording failed', { sessionId, err }),
      );
  };

  const manager: DesktopSessionManager = createDesktopSessionManager({
    networkPolicy: policyFor,
    onEgressDecision: recordEgress,
    host: deps.host ?? createDockerDesktopHost({ dockerBin: 'docker', logger: deps.log }),
    image: cfg.image,
    variant: cfg.variant,
    resolution: cfg.resolution,
    network: cfg.network,
    limits: cfg.limits,
    idleTimeoutMin: cfg.idleTimeoutMin,
    maxStepsPerRun: cfg.maxStepsPerRun,
    maxRunMinutes: cfg.maxRunMinutes,
    takeoverWaitMs: cfg.takeover.waitMs,
    // A person taking and returning control becomes `human` rows in the replay.
    recorder,
    logger: deps.log,
    now,
  });
  deps.disposers.push('desktop sessions', () => manager.disposeAll());

  // A run ends at `agent_done`; the next desktop call starts run N+1 with a fresh step budget.
  // D17: a flagged call that executed is recorded `granted` by the tool (runAction). One the approval
  // surface refused never reaches the tool: `after_tool_call` fires with `rejected`, and the flag is
  // still pending, so the denial becomes a row (no frame; nothing ran). A flag left over on a call
  // that ran by another path is dropped.
  deps.hooks.registerVoid('after_tool_call', async (payload) => {
    if (!payload.toolName.startsWith('desktop_')) return;
    if (manager.takeApprovalAsked(payload.toolCallId) === undefined || payload.rejected !== true) {
      return;
    }
    const ref = manager.nextSystemStep(payload.sessionId);
    const args = typeof payload.args === 'object' && payload.args !== null ? payload.args : {};
    const effect = 'effect' in args && typeof args.effect === 'string' ? args.effect : 'none';
    await recorder
      .appendStep({
        sessionId: payload.sessionId,
        runSeq: ref.runSeq,
        step: ref.step,
        tool: payload.toolName,
        args: payload.args,
        effect,
        approval: 'denied',
        guarded: manager.isGuarded(payload.sessionId),
        ...(payload.result.ok ? {} : { note: payload.result.error.slice(0, 500) }),
      })
      .catch((err: unknown) =>
        deps.log.warn('desktop denied-approval recording failed', {
          sessionId: payload.sessionId,
          err,
        }),
      );
  });

  deps.hooks.registerVoid('agent_done', async (payload) => {
    manager.endRun(payload.sessionId);
  });

  // Frame retention (`desktop.recording.retainDays`) also runs hourly: a long-lived `ethos serve`
  // would otherwise keep every frame of a month-long run until its next restart (DSK-009).
  const pruneRecordings = (): void => {
    recorder
      .prune(now() - cfg.recording.retainDays * DAY_MS)
      .catch((err: unknown) => deps.log.warn('desktop recording prune failed', { err }));
  };
  const pruneTimer = setInterval(pruneRecordings, HOUR_MS);
  pruneTimer.unref();
  deps.disposers.push('desktop recording prune', () => clearInterval(pruneTimer));

  if (deps.dockerAvailable) {
    // Start-up reaper (owner-scoped, see manager.reapOrphans) and frame retention, off the hot path.
    void manager
      .start()
      .then(() => recorder.prune(now() - cfg.recording.retainDays * DAY_MS))
      .catch((err: unknown) => deps.log.warn('desktop start-up maintenance failed', { err }));
  }

  const tools = createDesktopTools({
    manager,
    recorder,
    storage: deps.storage,
    logger: deps.log,
    ...(deps.clarifyBridge ? { clarifyBridge: deps.clarifyBridge } : {}),
    settle: cfg.settle,
    availability: () =>
      deps.dockerAvailable
        ? { ok: true }
        : {
            ok: false,
            reason:
              'Docker is not available: the desktop runs in a container and needs a running Docker daemon.',
          },
  });

  return {
    tools,
    manager,
    viewRegistry: manager.viewRegistry(),
    riskClassifier: createDesktopRiskClassifier(manager),
    runImageWindow: { keep: cfg.context.keepScreenshots, ceiling: cfg.context.ceiling },
  };
}
