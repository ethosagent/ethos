// Composes verifier-first goals (plan 03-verifier-first-goals, task D4): the ONE place the goal verifier,
// its review service, its evidence store, the check sandbox and the judge panel are built and bound
// together. `packages/wiring` is the composition root, so everything else (the goal runner, web-api, the
// CLI, the gateway) receives what this returns and builds none of it again.
//
// What this module guarantees, and what enforces it (rule 12):
//   - mode off builds nothing ................................................... `createGoalVerification` returns
//       null; pinned by "mode off returns null" and, at the loop, "mode off: build-agent-loop passes no verifier".
//   - the kill switch still finishes locked goals ............................... with mode off and a non-terminal
//       locked goal OR a goal awaiting approval (P6 extended) it returns a finish-only verifier (`needsApproval` ->
//       skip, so a NEW goal is never parked; `verify` runs); pinned by "finish-only" cases in
//       goal-verification.test.ts (M3: a new goal is skipped) and "mode off with only terminal locked goals builds nothing".
//   - approving starts no run (P28) ............................................. the review service has no resume;
//       hosts run `GoalRunner.resumeApproved` (goal-resume-sweep.ts); pinned by goal-approval-sweep.test.ts.
//   - a missing image degrades, it does not throw ............................... mode on without `image` composes an
//       unavailable sandbox and warns naming `goals.verifier.image`; pinned by "no image degrades" in goal-verification.test.ts.
//   - one review service ........................................................... the verifier's `autoLock` is
//       `review.autoLock`; no second service is built. Pinned by "the verifier's autoLock is the review service's".
//   - evidence bytes live under `<dataDir>/goals/evidence` through the compose-time Storage ... `createLockedEvidenceStore`;
//       pinned by "evidence is stored under goals/evidence through the compose-time storage".
//   - a put and a prune never overlap across processes ............................ `LockedEvidenceStore`
//       (goal-evidence-lock.ts); `allGoalIds` is the whole goals table.
//   - the lock records the real baseline ........................................... `buildLock` hashes the workspace
//       listing (`manifestSha256` is the sha256 of the listing the sandbox returns, 64 hex) and the digest-pinned
//       images; pinned by "the built lock carries the real baseline sha and the configured images".
//   - the judge pick is fixed from config aliases .................................. `pickCrossFamilyJudge` over
//       `goals.verifier.judge.models`; pinned by "judge pick fixed from config aliases". With one provider and
//       `sameFamily: review` the panel has no cross judge ("single provider + sameFamily review").
//   - with `judge.models` empty the cross judge is the first `providers.<n>` entry of another family ... `providerJudgeCandidates`
//       (goal-verification-models.ts), label `provider:<key>`; an explicit list never falls back. Pinned by
//       goal-verification-judge-fallback.test.ts.
//   - an image without a digest is a config error .................................. parse time (packages/config
//       `buildGoalVerifierConfig`); a MISSING image is the degrade above, not an error.
//   - no check ever runs on a worker's own posture claim ........................... `workerSandboxed` is
//       `posture.backend` docker or ssh; local, sandbox and none are unsandboxed. The ONE addition is a
//       mission goal (G-MSN-VERIFY): `missionSandboxed` is true only when the goal's exec is contained in
//       the mission box AND this verify call materialized its committed HEAD (`createMissionWorkspaces`,
//       mission-verified-sha.ts); the `sandbox` posture is never sandboxed by itself. Pinned by
//       "a mission goal adds sandboxed only through missionSandboxed" and mission-verify-merge-e2e.test.ts.
//   - a mission goal's checks run on the commit they stamp ........................ `workdirFor` is the goal's
//       verify dir (`materializeGoalCommit`), `buildLock` prepares it first (`prepareWorkspace`) and
//       `withMissionWorkspace` stamps the materialized sha only; a dirty tree is a retry. Pinned by
//       mission-verify-workspace.test.ts, mission-git-merge-loop.test.ts and mission-verify-merge-e2e.test.ts.
//
// Limitations (no enforcer):
//   - A goal parked in `needs_review` (or `awaiting_approval`) does not park its cloud workspace: `workspaceEventFor`
//     (extensions/goal-runner/src/workspace-port.ts) maps neither status to a `GoalWorkspacePort` call, so the
//     workspace keeps whatever lifecycle it had until the goal ends. The fix is in goal-runner, not in this
//     composition (a new `GoalParkReason` and a `createSandboxGoalPort` branch); left for a follow-up.
//   - `alreadyPassing` is not produced: the verifier runs a check before attempt 1 only AFTER the lock, and only
//     a check strong only through fail_to_pass (`runBaselineChecks`, goal-verifier verifier.ts; one that already
//     passes is weak at verify), so the approval card never warns "already passing". Left undefined on purpose.
//   - The panel is built once, from the worker families of the default personality plus the personalities
//     `goals.verifier.personalities` lists (a union: it can only exclude MORE judge candidates).
//   - Config is read once at compose: flipping `goals.verifier.mode` needs a restart.
//   - `--storage-opt size=` is probed once, at first use; a daemon that cannot enforce it runs checks with no
//     disk cap and `diskCapNote()` says so.
//   - The baseline listing is hashed at approval and captured at the start of attempt 1: a person editing the
//     workspace between the two makes the goal a `lock_violation` (review), by design (P24).

import { join } from 'node:path';
import { type GoalVerifierSettings, resolveGoalVerifier } from '@ethosagent/config';
import { DockerExecutionBackend } from '@ethosagent/execution-docker';
import type { CancelDecision, ReviewGoalStore } from '@ethosagent/goal-store/review';
import {
  type BuiltLock,
  buildLockPayload,
  type CheckSandbox,
  type CreatorGoalLimits,
  type CreatorSkipReason,
  createGoalVerifier,
  createJudgePanel,
  creatorFace,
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
import { createLockedEvidenceStore } from './goal-evidence-lock';
import {
  judgeCandidates,
  type ModelsConfig,
  providerJudgeCandidates,
} from './goal-verification-models';
import type { WiringConfig } from './index';
import type { UsageMeter } from './usage-meter';

export type GoalVerificationConfig = Pick<WiringConfig, 'goals'> & ModelsConfig;

/** The runner calls the review service makes; `GoalRunner` satisfies it, bound late (the runner needs this module's verifier first). */
export interface ReviewRunner {
  rejectAwaitingApproval(
    id: string,
    opts: { runUnverified: boolean; decision?: CancelDecision },
  ): Promise<boolean>;
  resume(id: string): Promise<boolean>;
  steer(id: string, m: string): boolean;
  /** `GoalRunner.finishReview`: the new status; null when the goal was not in review; 'unsupported' when the store cannot decide a review. */
  finishReview(
    id: string,
    d: {
      kind: 'accept' | 'reject' | 'exhaust';
      note: string;
      actor?: string;
      via?: 'web' | 'cli' | 'mission_yolo';
    },
  ): GoalStatus | null | 'unsupported';
}

export interface GoalVerificationInput {
  config: GoalVerificationConfig;
  dataDir: string;
  storage: Storage;
  goalStore: ReviewGoalStore;
  usageMeter: Pick<UsageMeter, 'meter'>;
  /** The provider for a `modelRegistry` alias (judge candidates). */
  llmFor(alias: string): Promise<LLMProvider>;
  /** The provider for a `providers.<n>` entry's default model (the D7 fallback judge, `judge.models` empty). */
  llmForProvider(providerKey: string): Promise<LLMProvider>;
  mainLlm: LLMProvider;
  /** The families of the worker's default and deep models, with the `goals.verifier.families` overrides applied. */
  workerModelFamilies(personalityId: string): ReadonlySet<ModelFamily>;
  /** Aliases whose family could not be classified, so the warning can name the key to set. */
  unknownWorkerAliases?(personalityId: string): readonly string[];
  /** What the "same family" judge slot is labelled. */
  primaryWorkerFamily?(personalityId: string): ModelFamily;
  executionPostureFor(personalityId: string): ExecutionPosture | undefined;
  /** The workdir the checks of `goal` run in: the personality's, or a mission goal's verify dir while materialized. */
  workdirFor(goal: Pick<Goal, 'id' | 'personalityId'>): string;
  /** A mission goal whose exec is contained and whose commit this call materialized (`workerSandboxed`). */
  missionSandboxed?(goal: Pick<Goal, 'id' | 'personalityId'>): boolean;
  /**
   * Called first by `buildLock` (the human-approval path), so the lock reads the same workdir the baseline will.
   * It may answer a release that `buildLock` runs in a `finally`, so the preparation does not outlive the build.
   */
  prepareWorkspace?(goal: Goal): Promise<(() => void) | undefined>;
  secrets: SecretsResolver;
  logger: Logger;
  /** The goal runner, late-bound. */
  runner: () => ReviewRunner;
  /** The personality the process runs as: its worker families seed the judge pick. */
  defaultPersonalityId: string;
  /** Test seams. */
  sandbox?: CheckSandbox;
  fetch?: typeof safeFetch;
  /** `GoalVerifierDeps.fetchFor`: a mission goal's `http` checks run through its `missionFetch`. */
  fetchFor?: (goal: Goal) => typeof safeFetch | null;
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
  /**
   * Whether the verifier applies to a personality's goals: mode is on, not the finish-only kill switch,
   * and the personality is listed (or the list is `all`). The same test `needsApproval` applies, from the
   * same `settings`; pinned by goal-verification-verifies.test.ts.
   */
  verifies(personalityId: string): boolean;
  /** The skip rule a goal about to be created would hit (`small`, `origin`), or null; a creator spec on it is refused. */
  creatorSkipReason(g: CreatorGoalLimits): CreatorSkipReason | null;
  /** Docker reachable now. */
  dockerAvailable(): Promise<boolean>;
  /** Which of `paths` exist in the goal's workspace now; null when it cannot be read (`goal_propose_checks`' `existingFiles`). */
  existingFiles(goal: Goal, paths: readonly string[]): Promise<ReadonlySet<string> | null>;
  /** Set when the daemon cannot enforce a disk cap; surfaces show it beside the checks. */
  diskCapNote(): Promise<string | null>;
  /** SQL drivers the deployment has an image for (`validateCheckSpec`). */
  configuredDrivers(): ReadonlySet<string>;
  channelApprovers(platform: string): ReadonlySet<string>;
  /** The judge slots the panel was built with; `[]` when no judge is configured. */
  judgeSlots: readonly JudgeSlot[];
  /**
   * True when at least one judge can vote: a cross slot exists, or `sameFamily` is `allow`. The same-family slot is
   * always in `judgeSlots` yet under `review` it never decides alone (extensions/goal-verifier `createJudgePanel`).
   */
  judgeCanVote: boolean;
  /** Every panel warning raised at compose time, the same ones logged; `goals.verifierStatus` shows these as is. */
  panelWarnings: readonly PanelWarning[];
}

export interface PanelWarning {
  code:
    | 'worker_unknown'
    | 'judge_model_missing'
    | 'single_provider_review'
    | 'single_provider_allow';
  message: string;
}

/** Every status a goal can still leave, in the order `lockedLiveGoal` prefers (running work before parked). */
const NON_TERMINAL: readonly GoalStatus[] = [
  'planning',
  'running',
  'judging',
  'retrying',
  'needs_clarification',
  'interrupted',
  'awaiting_approval',
  'needs_review',
];

const LOCK_BUILD_MS = 5 * 60_000;
const NO_DISK_CAP =
  'No disk cap: this docker daemon cannot enforce --storage-opt size, so a check can fill the container layer until its timeout.';

/**
 * A goal still alive that already has a lock: it must keep verifying whatever the mode says. One store query
 * (`listLockedGoalIds`), then the first by `NON_TERMINAL` status order (ties keep approval order). Exported for
 * goal-verification.test.ts "lockedLiveGoal prefers running work over a parked goal approved earlier".
 */
export function lockedLiveGoal(store: ReviewGoalStore): Goal | undefined {
  const live = store
    .listLockedGoalIds({ nonTerminalOnly: true })
    .flatMap((id) => store.get(id) ?? []);
  const rank = (g: Goal) => NON_TERMINAL.indexOf(g.status);
  return live.sort((x, y) => rank(x) - rank(y))[0];
}

/** A sandbox for a deployment with no usable image: nothing can run, and `isAvailable` says so (checks go to review). */
function unavailableSandbox(why: string): CheckSandbox {
  // Typed, so an approval that needs the workspace is a 503 / CLI exit 1, not a 500. Pinned by
  // goal-verification-evidence.test.ts "no image: approving refuses with the typed unavailable error".
  const refuse = (): never => {
    throw new ReviewServiceError('unavailable', why);
  };
  return {
    isAvailable: async () => false,
    manifest: async () => refuse(),
    diff: async () => refuse(),
    readFiles: async () => refuse(),
    run: async () => refuse(),
  };
}

export const workerSandboxed = (
  p: ExecutionPosture | undefined,
  missionSandboxed = false,
): boolean => p?.backend === 'docker' || p?.backend === 'ssh' || missionSandboxed;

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
  // The kill switch (P6, extended): with mode off the verifier stays composed, finish-only, while a locked goal
  // is still running OR a goal is parked `awaiting_approval`, so those can still finish or be rejected / run
  // unverified. A NEW goal is never parked in finish-only mode (`mode: 'off'` makes `needsApproval` skip).
  const locked = finishOnly ? lockedLiveGoal(i.goalStore) : undefined;
  const awaiting = finishOnly && i.goalStore.list({ status: 'awaiting_approval' }).length > 0;
  if (finishOnly && !locked && !awaiting) return null;

  // The check sandbox's image: configured, else (kill switch only) the one a live locked goal recorded.
  const sandboxImage =
    settings.image ?? (locked ? i.goalStore.getLock(locked.id)?.payload.sandbox.image : undefined);
  let lazy: LazyDockerSandbox | null = null;
  let sandbox: CheckSandbox;
  if (i.sandbox) {
    sandbox = i.sandbox;
  } else if (sandboxImage) {
    lazy = new LazyDockerSandbox(i, settings, sandboxImage);
    sandbox = lazy;
  } else {
    // No image is a verifier problem, never a reason to refuse `createAgentLoop` (chat, cron, every command
    // composes this): the sandbox is unavailable, so executable checks are unverifiable and approvals that
    // need the workspace are refused with this message. Pinned by goal-verification-wiring.test.ts "mode on
    // with no image does not break createAgentLoop" and goal-verification.test.ts "no image degrades".
    const why = finishOnly
      ? 'goals.verifier.mode is off and no image is known to verify the remaining goals'
      : `goals.verifier.mode is ${settings.mode} but goals.verifier.image is not set`;
    i.logger.warn(
      `goal verifier: ${why}. Executable checks cannot run (they are unverifiable) until you set goals.verifier.image: <image>@sha256:<64 hex digits> in ~/.ethos/config.yaml (needs bash, GNU coreutils, findutils, sed and git).`,
    );
    sandbox = unavailableSandbox(`${why}; set goals.verifier.image`);
  }

  // ---- evidence ------------------------------------------------------------------------------
  const evidence = createLockedEvidenceStore({
    dataDir: i.dataDir,
    storage: i.storage,
    goalStore: i.goalStore,
    ...(i.evidenceLockWaitMs !== undefined ? { waitMs: i.evidenceLockWaitMs } : {}),
  });

  // ---- the judge panel -----------------------------------------------------------------------
  const personalityIds = [
    ...new Set([
      i.defaultPersonalityId,
      ...(settings.personalities === 'all' ? [] : settings.personalities),
    ]),
  ];
  const workerFamilies = new Set<ModelFamily>();
  const panelWarnings: PanelWarning[] = [];
  const warn = (code: PanelWarning['code'], message: string): void => {
    panelWarnings.push({ code, message });
    i.logger.warn(`goal verifier: ${message}`);
  };
  for (const id of personalityIds) {
    for (const f of i.workerModelFamilies(id)) workerFamilies.add(f);
    const unknown = i.unknownWorkerAliases?.(id) ?? [];
    if (unknown.length > 0) {
      warn(
        'worker_unknown',
        `the worker model family of ${unknown.join(', ')} is unknown, so no judge can be proven cross-family. Set goals.verifier.families.<alias>: <family> for it.`,
      );
    }
  }
  // D7: an explicit `judge.models` is authoritative (no silent fallback); only an empty list searches `providers`.
  const fallback = settings.judge.models.length === 0;
  const { candidates, missing } = fallback
    ? { candidates: providerJudgeCandidates(i.config), missing: [] }
    : judgeCandidates(i.config, settings.judge.models);
  for (const alias of missing) {
    warn(
      'judge_model_missing',
      `goals.verifier.judge.models names "${alias}", which is not in the model registry; it is skipped.`,
    );
  }
  const pick = pickCrossFamilyJudge(workerFamilies, candidates, settings.families);
  let cross: JudgeSlot | null = null;
  if (pick.pick) {
    cross = {
      alias: pick.pick.alias,
      family: pick.pick.family,
      role: 'cross',
      llm: i.usageMeter.meter(
        await (fallback ? i.llmForProvider(pick.pick.providerEntryId) : i.llmFor(pick.pick.alias)),
        'goal_judge',
      ),
    };
  } else {
    // Always say why: under `allow` with an empty `judge.models` the fallback searched `providers` and found nothing.
    warn(
      settings.judge.sameFamily === 'review' ? 'single_provider_review' : 'single_provider_allow',
      `no cross-family judge (${pick.reason}). ${
        fallback
          ? 'No providers entry has a default model of another family: set goals.verifier.judge.models, or add a providers entry whose model is from another family. '
          : ''
      }${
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
    const release = await i.prepareWorkspace?.(goal);
    try {
      return await buildLockIn(goal, draft);
    } finally {
      release?.();
    }
  };
  const buildLockIn = async (goal: Goal, draft: GoalCheckDraft): Promise<BuiltLock> => {
    const signal = AbortSignal.timeout(LOCK_BUILD_MS);
    const ws = i.workdirFor(goal);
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
        if (f && 'error' in f && f.error === 'missing') {
          throw new ReviewServiceError(
            'lock_mismatch',
            `locked file ${p} does not exist in the workspace, so these checks cannot be locked; reject the checks so the goal drafts them again without it`,
          );
        }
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

  // The draft-time twin of `buildLockIn`'s read (goal_propose_checks drops what does not exist yet). Only a path the
  // sandbox reports `missing` is absent; any other failure keeps the path, and an unusable sandbox answers null.
  const existingFiles = async (
    goal: Goal,
    paths: readonly string[],
  ): Promise<ReadonlySet<string> | null> => {
    let release: (() => void) | undefined;
    try {
      release = await i.prepareWorkspace?.(goal);
      const signal = AbortSignal.timeout(LOCK_BUILD_MS);
      const ws = i.workdirFor(goal);
      const present = new Set<string>();
      for (let at = 0; at < paths.length; at += 100) {
        const chunk = paths.slice(at, at + 100);
        const read = await sandbox.readFiles(ws, chunk, signal);
        for (const p of chunk) {
          const f = read.find((r) => r.path === p);
          if (!(f && 'error' in f && f.error === 'missing')) present.add(p);
        }
      }
      return present;
    } catch {
      return null;
    } finally {
      release?.();
    }
  };

  const review = new GoalReviewService({
    store: i.goalStore,
    runner: {
      rejectAwaitingApproval: (id, o) => i.runner().rejectAwaitingApproval(id, o),
      finishReview: (id, d) => i.runner().finishReview(id, d),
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
    ...(i.fetchFor ? { fetchFor: i.fetchFor } : {}),
    review: { autoLock: (goalId) => review.autoLock(goalId) },
    autoApprove: settings.autoApprove,
    workspaceFor: i.workdirFor,
    workerSandboxed: (goal) =>
      workerSandboxed(
        i.executionPostureFor(goal.personalityId),
        i.missionSandboxed?.(goal) === true,
      ),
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
    ...creatorFace(settings),
    dockerAvailable: () => sandbox.isAvailable(),
    existingFiles,
    diskCapNote: async () => (lazy ? lazy.diskCapNote() : null),
    configuredDrivers: () => new Set(Object.keys(settings.images.byDriver)),
    channelApprovers,
    judgeSlots: panel.slots,
    judgeCanVote: cross !== null || settings.judge.sameFamily === 'allow',
    panelWarnings,
  };
}
