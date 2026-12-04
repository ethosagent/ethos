// The composition behind `ethos harness init | climb | run | status | tree | show | diff` (plan 05 Tasks C5, E5).
//
// `@ethosagent/harness-evolution` is an engine over ports; this file binds every port: the archive
// (`SQLiteEvolutionArchive`), variant blobs (`FsContentStore`), the eval source (`JsonlSplitSource`
// over `EvalRunner`), isolated loops (`createVariantLoop`), checks (`createVariantChecks`), the
// mutator (`createVariantMutator`), the run lock and the secret redactor. apps/ethos stays thin.
//
// Enforcers, by guarantee (rule 12):
//   - opt-in ................... `assertEnabled` / `evolutionGate`: `evolution.enabled`, `evolution.personalities`;
//                                `__tests__/harness-gate.test.ts`, `harness.test.ts` ("refuses ...").
//   - sandbox eval attested .... `applySandboxEval` via `createVariantLoop` (variant-sandbox.ts), not the
//                                gate; `search` builds one loop up front (`__tests__/variant-sandbox-mode.test.ts`).
//   - built-ins refuse (D16) ... `evolutionGate` with `personalityKind` (the registry's `builtin`
//                                flag, the same one `requireMutable` reads).
//   - every method gated once .. `begin` (inside `createHarness`): by personality, or by variant (the
//                                variant's own personality is gated after the prefix resolves).
//   - promotions reconciled first (D15) ... `Harness` calls `deps.reconcilePromotions` at the start of
//                                every method (`harness.test.ts` "calls reconcilePromotions first").
//   - nothing live is written .. this module and the engine hold no personality writer
//                                (`extensions/harness-evolution/src/__tests__/no-live-writes.test.ts`).
//   - eval output is scratch ... `createVariantEvalRunnerFactory` (`harness-eval-scratch.test.ts`);
//                                the scratch dir is removed at the end of a climb.
//
// Phase D: `deps.inbox` (`createVariantInbox`, harness-inbox.ts) binds D15 to the learning inbox and
// enables `send` / `restore`. Both only SUBMIT a `variant` candidate; promotion is `promote()`'s alone.

import { join } from 'node:path';
import { FsContentStore } from '@ethosagent/cas-fs';
import type { EvolutionSettings } from '@ethosagent/config';
import type { AgentLoop } from '@ethosagent/core';
import {
  type ClimbSummary,
  type ContextParts,
  computeMetrics,
  contextHashes,
  EVOLUTION_DB_RELATIVE,
  type EvalSuitePort,
  type EvolutionMetrics,
  insertRoot,
  JsonlSplitSource,
  type Mutator,
  type PromotionDeps,
  planRoot,
  reconcilePromotions,
  runClimb,
  runEvolution,
  type SendResult,
  SQLiteEvolutionArchive,
  type Submitter,
  submitContender,
  submitRestore,
  VariantBlobs,
  type VariantBlobs as VariantBlobsType,
  type VariantChecks,
  type VariantInboxPort,
  type VariantLoopFactory,
  type VariantRow,
} from '@ethosagent/harness-evolution';
import { createPersonalityRegistry } from '@ethosagent/personalities';
import { createVariantMutator } from '@ethosagent/skill-evolver';
import { EthosError, type LLMProvider, type Logger, type Storage } from '@ethosagent/types';
import {
  acquireEvolutionLockOrHolder,
  buildVariantChecks,
  createLivePersonalityReader,
  createVariantEvalRunnerFactory,
  createVariantLoop,
  EVOLUTION_SCORER_VERSION,
  evolutionRedact,
  evolutionScratchDir,
  evolutionTextChecks,
  trackLlmCost,
} from './evolution';
import { collectBlobs, type GcReport, type GcRequest } from './harness-gc';
import {
  type DetailView,
  type DiffView,
  detailView,
  diffView,
  type LineageNode,
  lineageView,
  type OverviewView,
  overviewView,
  type ShowView,
  type StatusView,
  showView,
  statusView,
  type TreeNode,
  treeView,
} from './harness-views';
import type { WiringConfig } from './index';

export type PersonalityKind = 'builtin' | 'user';

/** `HarnessDeps.personalityKind` over the real registry (`describe(id).builtin`, as `requireMutable`). */
export async function createPersonalityKindResolver(
  storage: Storage,
  dataDir: string,
): Promise<HarnessDeps['personalityKind']> {
  const registry = await createPersonalityRegistry({ storage, userPersonalitiesDir: dataDir });
  await registry.loadFromDirectory(join(dataDir, 'personalities'));
  return async (id) => {
    const d = registry.describe(id);
    return d ? (d.builtin ? 'builtin' : 'user') : null;
  };
}

/**
 * Refuses unless `evolution.enabled`, `personalityId` is listed in `evolution.personalities`, it is
 * a user personality (D16). `evalMode: sandbox` is not gated here: `applySandboxEval` owns it.
 * `kind` is null for a personality the registry does not know.
 *
 * Contract with the web service: each of the first four refusals carries `details.refusal` in
 * `evolution_disabled | not_opted_in | built_in | not_found`, so it maps by code, never by message.
 * Pinned by `__tests__/harness-gate.test.ts` "refusal codes".
 */
function assertEnabled(settings: Pick<EvolutionSettings, 'enabled'>): void {
  if (!settings.enabled) {
    throw new EthosError({
      code: 'CONFIG_INVALID',
      cause: 'Harness evolution is off (evolution.enabled is false).',
      action:
        'Opt in with `evolution.enabled: true` and list the personality in `evolution.personalities` in ~/.ethos/config.yaml.',
      details: { refusal: 'evolution_disabled' },
    });
  }
}

export function evolutionGate(
  settings: Pick<EvolutionSettings, 'enabled' | 'personalities' | 'evalMode'>,
  personalityId: string,
  kind: PersonalityKind | null,
): void {
  assertEnabled(settings);
  if (kind === null) {
    throw new EthosError({
      code: 'PERSONALITY_NOT_FOUND',
      cause: `Personality "${personalityId}" not found.`,
      action: 'Run `ethos personality list` to see available ids.',
      details: { refusal: 'not_found' },
    });
  }
  if (kind === 'builtin') {
    throw new EthosError({
      code: 'PERSONALITY_READ_ONLY',
      cause: `Personality "${personalityId}" is built-in; harness evolution only evolves user personalities.`,
      action: `Duplicate it first: \`ethos personality duplicate ${personalityId} <new-id>\`.`,
      details: { refusal: 'built_in' },
    });
  }
  if (!settings.personalities.includes(personalityId)) {
    throw new EthosError({
      code: 'CONFIG_INVALID',
      cause: `Personality "${personalityId}" is not listed in evolution.personalities.`,
      action: `Add it: \`evolution.personalities: ${[...settings.personalities, personalityId].join(', ')}\` in ~/.ethos/config.yaml.`,
      details: { refusal: 'not_opted_in' },
    });
  }
}

export interface HarnessDeps {
  settings: EvolutionSettings;
  wiringConfig: WiringConfig;
  storage: Storage;
  /** `~/.ethos` (or `ETHOS_STATE_DIR`). */
  dataDir: string;
  workingDir: string;
  log: Logger;
  personalityKind(personalityId: string): Promise<PersonalityKind | null>;
  /** The mutator's provider, already metered by the caller (`skill_evolver`). Called by `climb` only. */
  createLLM(): Promise<LLMProvider>;
  /** Extra D15 hook, called first by every `Harness` method (tests; production passes `inbox`). */
  reconcilePromotions?: () => Promise<void>;
  /**
   * The learning inbox, as a port (`createVariantInbox`, harness-inbox.ts). With it every method
   * first reconciles the archive from the inbox's `variant` candidates (D15, `reconcilePromotions`
   * in harness-evolution), and `send` / `restore` become available.
   */
  inbox?: VariantInboxPort;
  /**
   * Long-lived hosts (`ethos serve`) reconcile at most once per `minIntervalMs`; unset = every method
   * (the CLI). Pinned by `__tests__/harness.test.ts` "throttles reconcile".
   */
  reconcileThrottle?: { minIntervalMs: number; now?: () => number };
  /** Test seams: replace one port. Production passes none. */
  overrides?: {
    suite?: () => EvalSuitePort<AgentLoop>;
    mutator?: Mutator;
    loopFactory?: VariantLoopFactory<AgentLoop>;
    checks?: VariantChecks;
  };
}

export interface ClimbRequest {
  tasksPath: string;
  expectedPath: string;
  generations?: number;
  /** Per-run budget in USD (default `evolution.maxCostUsdPerRun`). */
  budgetUsd?: number;
  signal?: AbortSignal;
}

/** `ethos harness run`: a climb request plus the PRNG seed stored on the run row (D8). */
export interface RunRequest extends ClimbRequest {
  seed?: number;
}

/** The eval suite files `send` hashes today's context from, exactly as `climb` does. */
export interface SendRequest {
  tasksPath: string;
  expectedPath: string;
}

export interface HarnessSubmission {
  candidateId: string;
  variantId: string;
  personalityId: string;
  files: string[];
  /** The command a human runs to approve it (variant candidates need an override reason). */
  approve: string;
}

export interface Harness {
  init(
    personalityId: string,
  ): Promise<{ personalityId: string; rootId: string; epoch: number; created: boolean }>;
  climb(personalityId: string, req: ClimbRequest): Promise<ClimbSummary>;
  /**
   * The open-ended run (Task E5): DGM parent selection, staged evaluation, admission, held-out at
   * the end. Never submits to the inbox (O1): `send` is explicit.
   */
  run(personalityId: string, req: RunRequest): Promise<ClimbSummary>;
  status(personalityId: string): Promise<StatusView>;
  tree(personalityId: string): Promise<{ personalityId: string; nodes: TreeNode[] }>;
  show(idOrPrefix: string): Promise<ShowView>;
  /**
   * Submit a held-out winner to the inbox (D12/D13). Refuses without a recorded win. Without `req`
   * the suite is the one the run that recorded the win was given (`runs.tasks_path`); `no_suite`
   * when that run stored none or its files are gone.
   */
  send(idOrPrefix: string, req?: SendRequest): Promise<HarnessSubmission>;
  /**
   * Submit a root/admitted variant of `personalityId` as a restore candidate (D20). `submitter` is
   * who is asking (the web passes `{ origin: 'web', actor: 'web' }`); the CLI passes none.
   */
  restore(
    personalityId: string,
    idOrPrefix: string,
    submitter?: Submitter,
  ): Promise<HarnessSubmission>;
  diff(idOrPrefix: string, otherIdOrPrefix?: string): Promise<DiffView>;
  /** `ethos harness metrics` and `evolution.metrics` (plan 05 Task F1). Read-only. */
  metrics(personalityId: string): Promise<EvolutionMetrics>;
  /** `evolution.status`: the live pointer, the runs and the held-out quota. Read-only. */
  overview(personalityId: string): Promise<OverviewView>;
  /** `evolution.tree`: the tree with children, op rationale and held-out score. Read-only. */
  lineage(personalityId: string): Promise<{ personalityId: string; nodes: LineageNode[] }>;
  /** `evolution.variant`: one variant with its evaluations. Read-only. */
  detail(idOrPrefix: string): Promise<DetailView>;
  /**
   * `ethos harness gc` (Task G3): remove blobs no variant names. Dry run unless `apply`; `apply` holds
   * every archived personality's run lock and refuses while one is held. Not per personality: blobs are
   * shared, so the reference set is the whole archive (`harness-gc.ts`).
   */
  gc(req?: GcRequest): Promise<GcReport>;
  close(): void;
}

export type {
  DetailView,
  DiffView,
  GcReport,
  GcRequest,
  LineageNode,
  OverviewView,
  ShowView,
  StatusView,
  TreeNode,
};

const MIN_PREFIX = 6;

/** The `model:` line of a personality's config.yaml (the same flat `key: value` form the loader reads). */
function personalityModel(configYaml: string | null | undefined): string | undefined {
  const m = configYaml?.match(/^model:\s*(.+?)\s*$/m);
  return m?.[1]?.replace(/^["']|["']$/g, '');
}

export function createHarness(deps: HarnessDeps): Harness {
  const { storage, dataDir } = deps;
  let archive: SQLiteEvolutionArchive | null = null;
  let blobs: VariantBlobsType | null = null;
  let store: FsContentStore | null = null;

  async function open(): Promise<{ archive: SQLiteEvolutionArchive; blobs: VariantBlobsType }> {
    if (archive === null || blobs === null) {
      const dbPath = join(dataDir, EVOLUTION_DB_RELATIVE);
      await storage.mkdir(join(dataDir, 'learning', 'evolution'));
      archive = new SQLiteEvolutionArchive(dbPath);
      const root = join(dataDir, 'learning', 'evolution', 'blobs');
      await storage.mkdir(root);
      store = new FsContentStore(root, storage);
      blobs = new VariantBlobs(store);
    }
    return { archive, blobs };
  }

  /** D15: the optional hook, then the archive reconciled from the inbox's variant candidates. */
  let lastReconcile = Number.NEGATIVE_INFINITY;
  async function reconcile(): Promise<void> {
    const th = deps.reconcileThrottle;
    if (th) {
      const at = (th.now ?? Date.now)();
      if (at - lastReconcile < th.minIntervalMs) return;
      lastReconcile = at;
    }
    await deps.reconcilePromotions?.();
    if (deps.inbox) {
      const o = await open();
      await reconcilePromotions({ archive: o.archive, inbox: deps.inbox });
    }
  }

  interface Opened {
    archive: SQLiteEvolutionArchive;
    blobs: VariantBlobsType;
  }

  /**
   * Every method starts here: gate, then D15 reconcile, then open the archive. A `variantId` target
   * (id or prefix) is resolved AFTER the reconcile, then gated on the variant's own personality.
   */
  async function begin(target: { personalityId: string }): Promise<Opened>;
  async function begin(target: { variantId: string }): Promise<Opened & { variant: VariantRow }>;
  async function begin(
    target: { personalityId: string } | { variantId: string },
  ): Promise<Opened & { variant?: VariantRow }> {
    if ('personalityId' in target) {
      evolutionGate(
        deps.settings,
        target.personalityId,
        await deps.personalityKind(target.personalityId),
      );
      await reconcile();
      return open();
    }
    assertEnabled(deps.settings);
    await reconcile();
    const opened = await open();
    return { ...opened, variant: await resolveGated(opened.archive, target.variantId) };
  }

  /** `VariantChecks` over the live constitution, unless a test replaced the port. */
  async function buildChecks(): Promise<VariantChecks> {
    if (deps.overrides?.checks) return deps.overrides.checks;
    const built = await buildVariantChecks({
      storage,
      dataDir,
      workingDir: deps.workingDir,
      log: deps.log,
    });
    if (!built.ok) {
      throw new EthosError({
        code: 'CONFIG_INVALID',
        cause: `The constitution is malformed: ${built.error}`,
        action: 'Fix ~/.ethos/constitution.yaml (see safe-mode docs), then retry.',
        details: { refusal: 'config_invalid' },
      });
    }
    return built.checks;
  }

  async function promotionDeps(
    a: SQLiteEvolutionArchive,
    b: VariantBlobsType,
    withChecks: boolean,
  ): Promise<PromotionDeps> {
    if (!deps.inbox) {
      throw new EthosError({
        code: 'NOT_CONFIGURED',
        cause: 'No learning inbox is wired for harness evolution.',
        action: 'Run this through `ethos harness` (it binds the inbox).',
        details: { refusal: 'unavailable' },
      });
    }
    return {
      archive: a,
      blobs: b,
      readLive: createLivePersonalityReader({ storage, dataDir }),
      inbox: deps.inbox,
      checks: withChecks ? await buildChecks() : { validate: async () => ({ ok: true }) },
      textChecks: evolutionTextChecks,
      heldoutGate: {
        minDelta: deps.settings.heldout.minDelta,
        minVerifiedShare: deps.settings.heldout.minVerifiedShare,
        maxCostRatio: deps.settings.heldout.maxCostRatio,
      },
    };
  }

  /** The eval suite for `personalityId`: the test seam, else the JSONL split source (shared by climb and send). */
  function makeSuite(
    personalityId: string,
    req: SendRequest,
    runKey: string,
    llm: LLMProvider | null,
  ): EvalSuitePort<AgentLoop> {
    return (
      deps.overrides?.suite?.() ??
      new JsonlSplitSource<AgentLoop>({
        storage,
        tasksPath: req.tasksPath,
        expectedPath: req.expectedPath,
        personalityId,
        createRunner: createVariantEvalRunnerFactory({
          storage,
          dataDir,
          runId: runKey,
          ...(llm ? { llmProvider: llm } : {}),
        }),
        redact: evolutionRedact,
        onError: (err) => deps.log.warn('harness: eval source error', { err: String(err) }),
      })
    );
  }

  /** The context a score is only comparable within (D17): eval mode, scorer and the resolved model ids. */
  async function contextPartsFor(personalityId: string): Promise<ContextParts> {
    const live = await createLivePersonalityReader({ storage, dataDir })(personalityId);
    const modelIds = [deps.wiringConfig.model, personalityModel(live.files['config.yaml'])].filter(
      (m): m is string => typeof m === 'string' && m !== '',
    );
    return {
      evalMode: deps.settings.evalMode,
      scorerVersion: EVOLUTION_SCORER_VERSION,
      modelIds,
    };
  }

  function submission(r: SendResult, hint: (id: string) => string): HarnessSubmission {
    if (!r.ok) {
      throw new EthosError({
        code: 'INVALID_INPUT',
        cause: r.reason,
        action: 'See `ethos harness show <variant>` and `ethos harness tree <personality>`.',
        // The web RPC maps this to its 404/409 (apps/web-api evolution.service.ts); the CLI ignores it.
        details: { refusal: r.code },
      });
    }
    return {
      candidateId: r.candidateId,
      variantId: r.variantId,
      personalityId: r.personalityId,
      files: r.files,
      approve: hint(r.candidateId),
    };
  }

  /** `resolveVariant`, then the per-personality gate on the variant's own personality. */
  async function resolveGated(a: SQLiteEvolutionArchive, idOrPrefix: string): Promise<VariantRow> {
    const v = resolveVariant(a, idOrPrefix);
    evolutionGate(deps.settings, v.personalityId, await deps.personalityKind(v.personalityId));
    return v;
  }

  function resolveVariant(a: SQLiteEvolutionArchive, idOrPrefix: string): VariantRow {
    const exact = a.getVariant(idOrPrefix);
    if (exact) return exact;
    const matches =
      idOrPrefix.length >= MIN_PREFIX
        ? a.variantsByPrefix(idOrPrefix, deps.settings.personalities)
        : [];
    if (matches.length === 1 && matches[0]) return matches[0];
    throw new EthosError({
      code: 'INVALID_INPUT',
      cause:
        matches.length > 1
          ? `Variant prefix "${idOrPrefix}" matches more than one variant.`
          : `No variant matches "${idOrPrefix}".`,
      details: { refusal: matches.length > 1 ? 'ambiguous_variant' : 'variant_not_found' },
      action: `Use a longer id (at least ${MIN_PREFIX} characters); see \`ethos harness tree <personality>\`.`,
    });
  }

  /** One attempt, no queue: a live holder is named by pid. */
  async function lockOrRefuse(pid: string, action: string): Promise<{ release(): Promise<void> }> {
    const r = await acquireEvolutionLockOrHolder(dataDir, pid);
    if ('release' in r) return r;
    throw new EthosError({
      code: 'JOB_LOCK_FAILED',
      cause: `Another harness run (pid ${r.heldBy ?? 'unknown'}) holds the evolution lock for "${pid}".`,
      action,
    });
  }

  /** `climb` (v0 greedy) and `run` (v1 open-ended) share the composition; only the engine entry differs. */
  async function search(
    kind: 'climb' | 'run',
    personalityId: string,
    req: RunRequest,
  ): Promise<ClimbSummary> {
    const { archive: a, blobs: b } = await begin({ personalityId });
    const s = deps.settings;
    const runKey = `r${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
    const override = deps.overrides?.mutator;
    const llm = override ? null : await deps.createLLM();
    const tracked = llm ? trackLlmCost(llm) : null;
    const readLive = createLivePersonalityReader({ storage, dataDir });
    const suite = makeSuite(personalityId, req, runKey, llm);
    const loopFactory: VariantLoopFactory<AgentLoop> =
      deps.overrides?.loopFactory ??
      (async (variant) => {
        const handle = await createVariantLoop(deps.wiringConfig, variant, {
          dataDir,
          workingDir: deps.workingDir,
          evalMode: s.evalMode,
        });
        return { loop: handle.loop, runOptions: handle.runOptions, dispose: handle.dispose };
      });
    // Sandbox mode: one loop up front (the live files, no shadow), so a `sandbox_not_attested`
    // refusal comes before any run row, mutator call or evaluation.
    if (s.evalMode === 'sandbox') {
      const dir = join(dataDir, 'personalities', personalityId);
      const probe = { variantId: 'preflight', personalityId, personalityDir: dir, shadows: [] };
      await (await loopFactory(probe)).dispose();
    }
    const checks = await buildChecks();
    // `tracked` is null exactly when a test seam supplied the mutator.
    const mutator = tracked
      ? createVariantMutator(tracked.llm, {
          ...(s.mutatorModel ? { modelOverride: s.mutatorModel } : {}),
          ...(req.signal ? { abortSignal: req.signal } : {}),
          onRefusal: (r) => deps.log.warn('harness: mutator refusal', { code: r.code }),
          onError: (err) => deps.log.warn('harness: mutator error', { err: String(err) }),
        })
      : override;
    if (!mutator) {
      throw new EthosError({
        code: 'NOT_CONFIGURED',
        cause: 'No mutator is available for harness evolution.',
        action: 'Configure a provider so `climb` can propose variants.',
        details: { refusal: 'unavailable' },
      });
    }

    // One attempt, no queue: a live holder is named by pid (plan 05 Task E5).
    const lockFor = (pid: string) =>
      lockOrRefuse(pid, 'Wait for it to finish, or check `ethos harness status`.');

    // D17: scores are comparable only under equal models and scorer; both feed the context hash.
    const context = await contextPartsFor(personalityId);
    try {
      const engineDeps = {
        archive: a,
        blobs: b,
        suite,
        loopFactory,
        mutator,
        checks,
        textChecks: evolutionTextChecks,
        redact: evolutionRedact,
        readLive,
        context,
        acquireLock: lockFor,
        ...(tracked ? { mutatorCostUsd: () => tracked.costUsd() } : {}),
        onError: (err: unknown) => deps.log.warn('harness: engine error', { err: String(err) }),
      };
      const common = {
        personalityId,
        generations: req.generations ?? s.maxGenerations,
        maxCostUsdPerRun: req.budgetUsd ?? s.maxCostUsdPerRun,
        maxCostUsdPerGeneration: Math.min(
          s.maxCostUsdPerGeneration,
          req.budgetUsd ?? Number.POSITIVE_INFINITY,
        ),
        suite: { tasksPath: req.tasksPath, expectedPath: req.expectedPath },
        maxTrainTasks: s.maxTrainTasks,
        patience: s.patience,
        heldoutMinDelta: s.heldout.minDelta,
        heldoutMinVerifiedShare: s.heldout.minVerifiedShare,
        heldoutMaxCostRatio: s.heldout.maxCostRatio,
        maxHeldoutQueriesPerVersion: s.heldout.maxQueriesPerVersion,
        ...(req.seed !== undefined ? { seed: req.seed } : {}),
        ...(req.signal ? { signal: req.signal } : {}),
      };
      return kind === 'climb'
        ? await runClimb(engineDeps, common)
        : await runEvolution(engineDeps, {
            ...common,
            childrenPerGeneration: s.childrenPerGeneration,
            smokeTasks: s.smokeTasks,
            heldoutPerRun: s.heldout.perRun,
          });
    } finally {
      try {
        await storage.remove(evolutionScratchDir(dataDir, runKey), { recursive: true });
      } catch (err) {
        deps.log.warn('harness: scratch cleanup failed', { err: String(err) });
      }
    }
  }

  return {
    async init(personalityId) {
      const { archive: a, blobs: b } = await begin({ personalityId });
      // init writes blobs (possibly re-using an orphan's bytes) and a root row: it holds the run lock
      // so `gc --apply` cannot sweep between `blobs.put` and `insertRoot`.
      const lock = await lockOrRefuse(
        personalityId,
        'Wait for it to finish, then retry `ethos harness init`.',
      );
      try {
        const readLive = createLivePersonalityReader({ storage, dataDir });
        const plan = await planRoot({ archive: a, blobs: b, readLive }, personalityId);
        await insertRoot(
          { archive: a, blobs: b, now: () => new Date().toISOString() },
          plan,
          personalityId,
          null,
        );
        return { personalityId, rootId: plan.liveId, epoch: plan.epoch, created: !plan.existed };
      } finally {
        await lock.release();
      }
    },

    climb: (personalityId, req) => search('climb', personalityId, req),

    run: (personalityId, req) => search('run', personalityId, req),

    async status(personalityId) {
      const { archive: a } = await begin({ personalityId });
      return statusView(a, personalityId);
    },

    async tree(personalityId) {
      const { archive: a } = await begin({ personalityId });
      return treeView(a, personalityId);
    },

    async show(idOrPrefix) {
      const { archive: a, variant } = await begin({ variantId: idOrPrefix });
      return showView(a, variant);
    },

    async send(idOrPrefix, req) {
      const { archive: a, blobs: b, variant } = await begin({ variantId: idOrPrefix });
      const pid = variant.personalityId;
      const paths = req ?? a.suitePathsFor(variant.id);
      const ref = paths === null ? null : await makeSuite(pid, paths, 'send', null).resolve(pid);
      if (ref === null) {
        throw new EthosError({
          code: 'CONFIG_MISSING',
          cause: `No eval suite found for "${pid}"${paths === null ? ': the run that recorded the win stored no suite paths' : ''}.`,
          action: 'Pass --tasks and --expected: the win is checked against the current suite.',
          details: { refusal: 'no_suite' },
        });
      }
      const current = {
        contextHash: contextHashes(ref.version, await contextPartsFor(pid)).heldout,
        suiteVersion: ref.version,
      };
      const r = await submitContender(await promotionDeps(a, b, false), variant.id, current);
      return submission(
        r,
        (cid) =>
          `ethos learning approve ${cid} --override "held-out win recorded by ethos harness"`,
      );
    },

    async restore(personalityId, idOrPrefix, submitter) {
      const { archive: a, blobs: b } = await begin({ personalityId });
      const variant = resolveVariant(a, idOrPrefix);
      if (variant.personalityId !== personalityId) {
        throw new EthosError({
          code: 'INVALID_INPUT',
          cause: `Variant ${variant.id.slice(0, 12)} belongs to "${variant.personalityId}", not "${personalityId}".`,
          action: `Use \`ethos harness restore ${variant.personalityId} ${variant.id.slice(0, 12)}\`.`,
          details: { refusal: 'variant_mismatch' },
        });
      }
      const r = await submitRestore(await promotionDeps(a, b, true), variant.id, submitter);
      return submission(
        r,
        (cid) => `ethos learning approve ${cid} --override "restore ancestor ${variant.id}"`,
      );
    },

    async diff(idOrPrefix, otherIdOrPrefix) {
      const { archive: a, blobs: b, variant: right } = await begin({ variantId: idOrPrefix });
      const left = otherIdOrPrefix
        ? await resolveGated(a, otherIdOrPrefix)
        : right.parentId !== null
          ? a.getVariant(right.parentId)
          : null;
      if (!left) {
        throw new EthosError({
          code: 'INVALID_INPUT',
          cause: `Variant ${right.id.slice(0, 12)} has no parent to compare with.`,
          action: 'Pass a second variant: `ethos harness diff <a> <b>`.',
          details: { refusal: 'no_parent' },
        });
      }
      return diffView(b, left, right);
    },

    async metrics(personalityId) {
      const { archive: a } = await begin({ personalityId });
      return computeMetrics(a.metricsInput(personalityId), {
        maxQueriesPerVersion: deps.settings.heldout.maxQueriesPerVersion,
      });
    },

    async overview(personalityId) {
      const { archive: a } = await begin({ personalityId });
      return overviewView(a, personalityId, deps.settings.heldout.maxQueriesPerVersion);
    },

    async lineage(personalityId) {
      const { archive: a } = await begin({ personalityId });
      return lineageView(a, personalityId);
    },

    async detail(idOrPrefix) {
      const { archive: a, variant } = await begin({ variantId: idOrPrefix });
      return detailView(a, variant);
    },

    async gc(req = {}) {
      assertEnabled(deps.settings);
      const { archive: a } = await open();
      if (store === null) throw new Error('harness gc: content store not open');
      const held: Array<{ release(): Promise<void> }> = [];
      try {
        if (req.apply) {
          // Union: an opted-in personality with no archived variant yet can still be mid-`init`.
          const pids = new Set([...a.blobRefs().personalities, ...deps.settings.personalities]);
          for (const pid of [...pids].sort()) {
            held.push(
              await lockOrRefuse(
                pid,
                'Wait for it to finish, then retry `ethos harness gc --apply`.',
              ),
            );
          }
        }
        // Read AFTER every lock is held: nothing can add a reference between this read and the sweep.
        const refs = a.blobRefs();
        return await collectBlobs({
          store,
          referenced: refs.hashes,
          apply: req.apply === true,
          now: (req.now ?? Date.now)(),
          log: deps.log,
        });
      } finally {
        for (const l of held) await l.release();
      }
    },

    close() {
      archive?.close();
      archive = null;
      blobs = null;
      store = null;
    },
  };
}
