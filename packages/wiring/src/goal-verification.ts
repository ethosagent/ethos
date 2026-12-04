// Composes verifier-first goals (plan 03-verifier-first-goals, task D4): the ONE place the goal verifier,
// its review service, its evidence store, the check sandbox and the judge panel are built and bound
// together. `packages/wiring` is the composition root, so everything else (the goal runner, web-api, the
// CLI, the gateway) receives what this returns and builds none of it again.
//
// What this module guarantees, and what enforces it (rule 12):
//   - mode off builds nothing ................................................... `createGoalVerification` returns
//       null; pinned by "mode off returns null" and, at the loop, "mode off: build-agent-loop passes no verifier".
//   - the kill switch still finishes locked goals ............................... with mode off and a non-terminal
//       locked goal in the store it returns a finish-only verifier (`needsApproval` -> skip, `verify` runs);
//       pinned by "mode off with a non-terminal locked goal composes a finish-only verifier" and "mode off with
//       only terminal locked goals builds nothing".
//   - one review service ........................................................... the verifier's `autoLock` is
//       `review.autoLock`; no second service is built. Pinned by "the verifier's autoLock is the review service's".
//   - evidence bytes live under `<dataDir>/goals/evidence` through the compose-time Storage ... `FsContentStore`;
//       pinned by "evidence is stored under goals/evidence through the compose-time storage".
//   - a put and a prune never overlap across processes ............................ `LockedEvidenceStore`
//       (goal-evidence-lock.ts); `allGoalIds` is the whole goals table.
//   - the lock records the real baseline ........................................... `buildLock` hashes the workspace
//       listing (`manifestSha256` is the sha256 of the listing the sandbox returns, 64 hex) and the digest-pinned
//       images; pinned by "the built lock carries the real baseline sha and the configured images".
//   - the judge pick is fixed from config aliases .................................. `pickCrossFamilyJudge` over
//       `goals.verifier.judge.models`; pinned by "judge pick fixed from config aliases". With one provider and
//       `sameFamily: review` the panel has no cross judge ("single provider + sameFamily review").
//   - an image without a digest is a config error .................................. parse time (packages/config
//       `buildGoalVerifierConfig`) and here when mode is not off and no image is set; pinned by
//       "image without digest is a config error".
//   - no check ever runs on a worker's own posture claim ........................... `workerSandboxed` is
//       `posture.backend` docker or ssh; local, sandbox and none are unsandboxed.
//
// Limitations (no enforcer):
//   - A goal parked in `needs_review` (or `awaiting_approval`) does not park its cloud workspace: `workspaceEventFor`
//     (extensions/goal-runner/src/workspace-port.ts) maps neither status to a `GoalWorkspacePort` call, so the
//     workspace keeps whatever lifecycle it had until the goal ends. The fix is in goal-runner, not in this
//     composition (a new `GoalParkReason` and a `createSandboxGoalPort` branch); left for a follow-up.
//   - `alreadyPassing` (the baseline run of the checks) is not produced: nothing in the verifier runs checks
//     before attempt 1, so the approval card never warns "already passing". Left undefined on purpose.
//   - The panel is built once, from the worker families of the default personality plus the personalities
//     `goals.verifier.personalities` lists (a union: it can only exclude MORE judge candidates).
//   - Config is read once at compose: flipping `goals.verifier.mode` needs a restart.
//   - `--storage-opt size=` is probed once, at first use; a daemon that cannot enforce it runs checks with no
//     disk cap and `diskCapNote()` says so.
//   - The baseline listing is hashed at approval and captured at the start of attempt 1: a person editing the
//     workspace between the two makes the goal a `lock_violation` (review), by design (P24).

import { join } from 'node:path';
import { FsContentStore } from '@ethosagent/cas-fs';
import { type GoalVerifierSettings, resolveGoalVerifier } from '@ethosagent/config';
import { DockerExecutionBackend } from '@ethosagent/execution-docker';
import type { SQLiteGoalStore } from '@ethosagent/goal-store';
import {
  type BuiltLock,
  buildLockPayload,
  type CheckSandbox,
  createGoalVerifier,
  createJudgePanel,
  DockerCheckSandbox,
  type EvidenceStore,
  GoalReviewService,
  type GoalVerifier,
  type JudgeSlot,
  type ModelFamily,
  pickCrossFamilyJudge,
  ReviewServiceError,
  sha256Hex,
} from '@ethosagent/goal-verifier';
import { safeFetch } from '@ethosagent/safety-network';
import type {
  ExecutionPosture,
  Goal,
  GoalCheckDraft,
  GoalStatus,
  LLMProvider,
  Logger,
  SecretsResolver,
  Storage,
} from '@ethosagent/types';
import { EthosError } from '@ethosagent/types';
import { goalEvidenceLockPath, LockedEvidenceStore } from './goal-evidence-lock';
import { judgeCandidates, type ModelsConfig } from './goal-verification-models';
import type { WiringConfig } from './index';
import type { UsageMeter } from './usage-meter';

export type GoalVerificationConfig = Pick<WiringConfig, 'goals'> & ModelsConfig;

/** The runner calls the review service makes; `GoalRunner` satisfies it, bound late (the runner needs this module's verifier first). */
export interface ReviewRunner {
  resumeAfterApproval(id: string): Promise<boolean>;
  rejectAwaitingApproval(id: string, opts: { runUnverified: boolean }): Promise<boolean>;
  resume(id: string): Promise<boolean>;
  steer(id: string, m: string): boolean;
}

export interface GoalVerificationInput {
  config: GoalVerificationConfig;
  dataDir: string;
  storage: Storage;
  goalStore: SQLiteGoalStore;
  usageMeter: Pick<UsageMeter, 'meter'>;
  /** The provider for a `modelRegistry` alias (judge candidates). */
  llmFor(alias: string): Promise<LLMProvider>;
  mainLlm: LLMProvider;
  /** The families of the worker's default and deep models, with the `goals.verifier.families` overrides applied. */
  workerModelFamilies(personalityId: string): ReadonlySet<ModelFamily>;
  /** Aliases whose family could not be classified, so the warning can name the key to set. */
  unknownWorkerAliases?(personalityId: string): readonly string[];
  /** What the "same family" judge slot is labelled. */
  primaryWorkerFamily?(personalityId: string): ModelFamily;
  executionPostureFor(personalityId: string): ExecutionPosture | undefined;
  workdirFor(personalityId: string): string;
  secrets: SecretsResolver;
  logger: Logger;
  /** The goal runner, late-bound. */
  runner: () => ReviewRunner;
  /** The personality the process runs as: its worker families seed the judge pick. */
  defaultPersonalityId: string;
  /** Test seams. */
  sandbox?: CheckSandbox;
  fetch?: typeof safeFetch;
  evidenceLockWaitMs?: number;
}

export interface GoalVerification {
  verifier: GoalVerifier;
  review: GoalReviewService;
  evidence: EvidenceStore;
  /** The mode in force. `off` here means the finish-only verifier of the kill switch. */
  mode: 'off' | 'optional' | 'required';
  finishOnly: boolean;
  settings: GoalVerifierSettings;
  /** Docker reachable now. */
  dockerAvailable(): Promise<boolean>;
  /** Set when the daemon cannot enforce a disk cap; surfaces show it beside the checks. */
  diskCapNote(): Promise<string | null>;
  /** SQL drivers the deployment has an image for (`validateCheckSpec`). */
  configuredDrivers(): ReadonlySet<string>;
  channelApprovers(platform: string): ReadonlySet<string>;
  /** The judge slots the panel was built with; `[]` when no judge is configured. */
  judgeSlots: readonly JudgeSlot[];
}

const TERMINAL: ReadonlySet<GoalStatus> = new Set([
  'completed',
  'exhausted',
  'failed',
  'cancelled',
]);
const NON_TERMINAL: readonly GoalStatus[] = [
  'planning',
  'running',
  'judging',
  'retrying',
  'needs_clarification',
  'interrupted',
  'awaiting_approval',
  'needs_review',
].filter((s): s is GoalStatus => !TERMINAL.has(s as GoalStatus));

const LOCK_BUILD_MS = 5 * 60_000;
const NO_DISK_CAP =
  'No disk cap: this docker daemon cannot enforce --storage-opt size, so a check can fill the container layer until its timeout.';

/** A goal still alive that already has a lock: it must keep verifying whatever the mode says. */
function lockedLiveGoal(store: SQLiteGoalStore): Goal | undefined {
  for (const status of NON_TERMINAL) {
    for (const g of store.list({ status })) if (store.getLock(g.id)) return g;
  }
  return undefined;
}

export const workerSandboxed = (p: ExecutionPosture | undefined): boolean =>
  p?.backend === 'docker' || p?.backend === 'ssh';

/** Wraps `DockerCheckSandbox`, built on first use so compose stays cheap and the quota probe waits for a reachable daemon. */
class LazyDockerSandbox implements CheckSandbox {
  private inner: Promise<DockerCheckSandbox> | null = null;
  private diskCapped = false;

  constructor(
    private readonly i: GoalVerificationInput,
    private readonly settings: GoalVerifierSettings,
    private readonly image: string,
  ) {}

  private build(): Promise<DockerCheckSandbox> {
    this.inner ??= (async () => {
      const { settings, i } = this;
      const backend = new DockerExecutionBackend({
        config: {
          memoryMb: settings.memoryMb,
          ...(settings.diskMb > 0 ? { diskMb: settings.diskMb } : {}),
          images: { default: this.image },
        },
        secrets: i.secrets,
        logger: i.logger,
      });
      // Nothing is cached while the daemon is unreachable: the next call probes again.
      if (!(await backend.isAvailable())) throw new Error('docker is not available');
      const quota = settings.diskMb > 0 ? await backend.resolveDiskQuotaMb() : undefined;
      this.diskCapped = settings.diskMb > 0 && quota === undefined;
      const uid = typeof process.getuid === 'function' ? process.getuid() : 0;
      const gid = typeof process.getgid === 'function' ? process.getgid() : 0;
      if (uid <= 0 || gid <= 0) {
        i.logger.warn(
          'goal verifier: the process runs as root, and checks never do; they run as uid/gid 1000.',
        );
      }
      const limits = settings.limits;
      return new DockerCheckSandbox({
        storage: i.storage,
        stagingRoot: join(i.dataDir, 'goals', 'staging'),
        memoryMb: settings.memoryMb,
        diskMb: quota ?? 0,
        uid: uid > 0 ? uid : 1000,
        gid: gid > 0 ? gid : 1000,
        logger: i.logger,
        image: this.image,
        ethosHome: i.dataDir,
        limits: {
          ...(limits.listingBytes !== undefined ? { listingBytes: limits.listingBytes } : {}),
          ...(limits.fileBytes !== undefined ? { fileBytes: limits.fileBytes } : {}),
          ...(limits.utilityTimeoutSec !== undefined
            ? { utilityTimeoutMs: limits.utilityTimeoutSec * 1000 }
            : {}),
          ...(limits.preludeTimeoutSec !== undefined
            ? { preludeTimeoutMs: limits.preludeTimeoutSec * 1000 }
            : {}),
          ...(limits.cpTimeoutSec !== undefined ? { cpTimeoutMs: limits.cpTimeoutSec * 1000 } : {}),
        },
      });
    })();
    // A failed build is not cached: a daemon that comes up later must work.
    this.inner.catch(() => {
      this.inner = null;
    });
    return this.inner;
  }

  async isAvailable(): Promise<boolean> {
    try {
      return await (await this.build()).isAvailable();
    } catch {
      return false;
    }
  }

  async diskCapNote(): Promise<string | null> {
    try {
      await this.build();
    } catch {
      return null;
    }
    return this.diskCapped ? NO_DISK_CAP : null;
  }

  async run(...a: Parameters<CheckSandbox['run']>) {
    return (await this.build()).run(...a);
  }
  async manifest(...a: Parameters<CheckSandbox['manifest']>) {
    return (await this.build()).manifest(...a);
  }
  async diff(...a: Parameters<CheckSandbox['diff']>) {
    return (await this.build()).diff(...a);
  }
  async readFiles(...a: Parameters<CheckSandbox['readFiles']>) {
    return (await this.build()).readFiles(...a);
  }
}

export async function createGoalVerification(
  i: GoalVerificationInput,
): Promise<GoalVerification | null> {
  const settings = resolveGoalVerifier(i.config);
  const finishOnly = settings.mode === 'off';
  if (finishOnly && !lockedLiveGoal(i.goalStore)) return null;

  // The check sandbox's image: configured, else (kill switch only) the one a live locked goal recorded.
  const locked = finishOnly ? lockedLiveGoal(i.goalStore) : undefined;
  const sandboxImage =
    settings.image ?? (locked ? i.goalStore.getLock(locked.id)?.payload.sandbox.image : undefined);
  if (!sandboxImage && !i.sandbox) {
    if (finishOnly) {
      i.logger.warn(
        'goal verifier: goals.verifier.mode is off, locked goals are still running, and no image is known to verify them; they will go to review.',
      );
      return null;
    }
    throw new EthosError({
      code: 'CONFIG_INVALID',
      cause: `goals.verifier.mode is ${settings.mode} but goals.verifier.image is not set.`,
      action:
        'Set goals.verifier.image: <image>@sha256:<64 hex digits> in ~/.ethos/config.yaml (needs bash, GNU coreutils, findutils, sed and git), or set goals.verifier.mode: off.',
    });
  }

  const lazy = i.sandbox ? null : new LazyDockerSandbox(i, settings, sandboxImage ?? '');
  const sandbox: CheckSandbox = i.sandbox ?? (lazy as LazyDockerSandbox);

  // ---- evidence ------------------------------------------------------------------------------
  const cas = new FsContentStore(join(i.dataDir, 'goals', 'evidence'), i.storage);
  const evidence = new LockedEvidenceStore(
    {
      cas,
      rows: i.goalStore,
      allGoalIds: () => i.goalStore.list().map((g) => g.id),
    },
    {
      path: goalEvidenceLockPath(i.dataDir),
      ...(i.evidenceLockWaitMs !== undefined ? { waitMs: i.evidenceLockWaitMs } : {}),
    },
  );

  // ---- the judge panel -----------------------------------------------------------------------
  const personalityIds = [
    ...new Set([
      i.defaultPersonalityId,
      ...(settings.personalities === 'all' ? [] : settings.personalities),
    ]),
  ];
  const workerFamilies = new Set<ModelFamily>();
  for (const id of personalityIds) {
    for (const f of i.workerModelFamilies(id)) workerFamilies.add(f);
    const unknown = i.unknownWorkerAliases?.(id) ?? [];
    if (unknown.length > 0) {
      i.logger.warn(
        `goal verifier: the worker model family of ${unknown.join(', ')} is unknown, so no judge can be proven cross-family. Set goals.verifier.families.<alias>: <family> for it.`,
      );
    }
  }
  const { candidates, missing } = judgeCandidates(i.config, settings.judge.models);
  for (const alias of missing) {
    i.logger.warn(
      `goal verifier: goals.verifier.judge.models names "${alias}", which is not in the model registry; it is skipped.`,
    );
  }
  const pick = pickCrossFamilyJudge(workerFamilies, candidates, settings.families);
  let cross: JudgeSlot | null = null;
  if (pick.pick) {
    cross = {
      alias: pick.pick.alias,
      family: pick.pick.family,
      role: 'cross',
      llm: i.usageMeter.meter(await i.llmFor(pick.pick.alias), 'goal_judge'),
    };
  } else if (settings.judge.models.length > 0 || settings.judge.sameFamily === 'review') {
    i.logger.warn(
      `goal verifier: no cross-family judge (${pick.reason}). ${
        settings.judge.sameFamily === 'review'
          ? 'Rubric items go to a person.'
          : 'The worker family judges alone and the goal level drops to verified_host.'
      }`,
    );
  }
  const same: JudgeSlot = {
    alias: 'worker',
    family: i.primaryWorkerFamily?.(i.defaultPersonalityId) ?? 'unknown',
    role: 'same',
    llm: i.usageMeter.meter(i.mainLlm, 'goal_judge'),
  };
  const panel = createJudgePanel({ cross, same, sameFamilyPolicy: settings.judge.sameFamily });

  // ---- review service + verifier -------------------------------------------------------------
  const channelApprovers = (platform: string): ReadonlySet<string> =>
    new Set(settings.channelApprovers[platform] ?? []);

  const buildLock = async (goal: Goal, draft: GoalCheckDraft): Promise<BuiltLock> => {
    const signal = AbortSignal.timeout(LOCK_BUILD_MS);
    const ws = i.workdirFor(goal.personalityId);
    const paths = [
      ...new Set(
        draft.spec.checks.flatMap((c) =>
          c.kind === 'test' || c.kind === 'command' ? (c.lockFiles ?? []) : [],
        ),
      ),
    ].sort();
    const files: Array<{ path: string; text: string }> = [];
    for (let at = 0; at < paths.length; at += 100) {
      const chunk = paths.slice(at, at + 100);
      const read = await sandbox.readFiles(ws, chunk, signal);
      for (const p of chunk) {
        const f = read.find((r) => r.path === p);
        if (!f || 'error' in f) {
          throw new ReviewServiceError(
            'lock_mismatch',
            `locked file ${p} cannot be read from the workspace${f && 'error' in f ? `: ${f.error}` : ''}`,
          );
        }
        files.push({ path: p, text: f.content });
      }
    }
    const manifest = await sandbox.manifest(ws, signal);
    const built = buildLockPayload({
      goalId: goal.id,
      goalTextSha256: sha256Hex(goal.goalText),
      spec: draft.spec,
      lockedFiles: files.map((f) => ({
        path: f.path,
        sha256: sha256Hex(f.text),
        bytes: Buffer.byteLength(f.text, 'utf-8'),
      })),
      baseline: { gitHead: manifest.gitHead, manifestSha256: sha256Hex(manifest.listing) },
      sandbox: { image: sandboxImage ?? '', imagesByDriver: { ...settings.images.byDriver } },
      judge: { panel: panel.slots.map((s) => ({ alias: s.alias, family: s.family })) },
    });
    return { ...built, files };
  };

  const review = new GoalReviewService({
    store: i.goalStore,
    runner: {
      resumeAfterApproval: (id) => i.runner().resumeAfterApproval(id),
      rejectAwaitingApproval: (id, o) => i.runner().rejectAwaitingApproval(id, o),
      resume: (id) => i.runner().resume(id),
      steer: (id, m) => i.runner().steer(id, m),
    },
    evidence,
    buildLock,
    channelApprovers,
    autoApprove: settings.autoApprove,
  });

  const verifier = createGoalVerifier({
    store: i.goalStore,
    sandbox,
    evidence,
    panel,
    secrets: i.secrets,
    fetch: i.fetch ?? safeFetch,
    review: { autoLock: (goalId) => review.autoLock(goalId) },
    autoApprove: settings.autoApprove,
    workspaceFor: i.workdirFor,
    workerSandboxed: (personalityId) => workerSandboxed(i.executionPostureFor(personalityId)),
    mode: settings.mode,
    smallGoalUsd: settings.smallGoalUsd,
    skipOrigins: settings.skipOrigins,
    personalities: settings.personalities,
    images: { default: sandboxImage ?? '', byDriver: settings.images.byDriver },
    maxVerifySec: settings.maxVerifySec,
    logger: i.logger,
  });

  return {
    verifier,
    review,
    evidence,
    mode: settings.mode,
    finishOnly,
    settings,
    dockerAvailable: () => sandbox.isAvailable(),
    diskCapNote: async () => (lazy ? lazy.diskCapNote() : null),
    configuredDrivers: () => new Set(Object.keys(settings.images.byDriver)),
    channelApprovers,
    judgeSlots: panel.slots,
  };
}
