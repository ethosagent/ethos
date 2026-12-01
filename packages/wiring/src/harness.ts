// The composition behind `ethos harness init | climb | status | tree | show | diff` (plan 05 Task C5).
//
// `@ethosagent/harness-evolution` is an engine over ports; this file binds every port: the archive
// (`SQLiteEvolutionArchive`), variant blobs (`FsContentStore`), the eval source (`JsonlSplitSource`
// over `EvalRunner`), isolated loops (`createVariantLoop`), checks (`createVariantChecks`), the
// mutator (`createVariantMutator`), the run lock and the secret redactor. apps/ethos stays thin.
//
// Enforcers, by guarantee (rule 12):
//   - opt-in ................... `evolutionGate`: `evolution.enabled`, `evolution.personalities`;
//                                `__tests__/harness-gate.test.ts`, `harness.test.ts` ("refuses ...").
//   - built-ins refuse (D16) ... `evolutionGate` with `personalityKind` (the registry's `builtin`
//                                flag, the same one `requireMutable` reads).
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
import { loadConstitution } from '@ethosagent/constitution';
import type { AgentLoop } from '@ethosagent/core';
import {
  type ClimbSummary,
  type ContextParts,
  contextHash,
  EVOLUTION_DB_RELATIVE,
  type EvalSuitePort,
  insertRoot,
  JsonlSplitSource,
  type MutationOp,
  type Mutator,
  manifestDiff,
  type PromotionDeps,
  planRoot,
  reconcilePromotions,
  runClimb,
  type SendResult,
  SQLiteEvolutionArchive,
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
  acquireEvolutionLock,
  createLivePersonalityReader,
  createVariantChecks,
  createVariantEvalRunnerFactory,
  createVariantLoop,
  EVOLUTION_SCORER_VERSION,
  evolutionRedact,
  evolutionScratchDir,
  evolutionTextChecks,
  trackLlmCost,
} from './evolution';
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
 * a user personality (D16) and the eval mode is one this build can run (`dry` only before plan 07).
 * `kind` is null for a personality the registry does not know.
 */
export function evolutionGate(
  settings: Pick<EvolutionSettings, 'enabled' | 'personalities' | 'evalMode'>,
  personalityId: string,
  kind: PersonalityKind | null,
): void {
  if (!settings.enabled) {
    throw new EthosError({
      code: 'CONFIG_INVALID',
      cause: 'Harness evolution is off (evolution.enabled is false).',
      action:
        'Opt in with `evolution.enabled: true` and list the personality in `evolution.personalities` in ~/.ethos/config.yaml.',
    });
  }
  if (kind === null) {
    throw new EthosError({
      code: 'PERSONALITY_NOT_FOUND',
      cause: `Personality "${personalityId}" not found.`,
      action: 'Run `ethos personality list` to see available ids.',
    });
  }
  if (kind === 'builtin') {
    throw new EthosError({
      code: 'PERSONALITY_READ_ONLY',
      cause: `Personality "${personalityId}" is built-in; harness evolution only evolves user personalities.`,
      action: `Duplicate it first: \`ethos personality duplicate ${personalityId} <new-id>\`.`,
    });
  }
  if (!settings.personalities.includes(personalityId)) {
    throw new EthosError({
      code: 'CONFIG_INVALID',
      cause: `Personality "${personalityId}" is not listed in evolution.personalities.`,
      action: `Add it: \`evolution.personalities: ${[...settings.personalities, personalityId].join(', ')}\` in ~/.ethos/config.yaml.`,
    });
  }
  if (settings.evalMode !== 'dry') {
    throw new EthosError({
      code: 'INVALID_INPUT',
      cause: `evolution.evalMode "${settings.evalMode}" is not available yet.`,
      action:
        'Use `evolution.evalMode: dry` (sandbox evaluation needs the sandbox providers plan).',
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

/** The eval suite files `send` hashes today's context from, exactly as `climb` does. */
export interface SendRequest {
  tasksPath: string;
  expectedPath: string;
}

export interface TreeNode {
  id: string;
  parentId: string | null;
  depth: number;
  status: VariantRow['status'];
  statusReason: string | null;
  epoch: number;
  opKind: MutationOp['kind'] | null;
  alpha: number | null;
  promotionState: VariantRow['promotionState'];
  live: boolean;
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
  status(personalityId: string): Promise<{
    personalityId: string;
    live: string | null;
    variants: number;
    epochs: number;
    counts: Record<string, number>;
    bestId: string | null;
    bestAlpha: number | null;
  }>;
  tree(personalityId: string): Promise<{ personalityId: string; nodes: TreeNode[] }>;
  show(idOrPrefix: string): Promise<{
    variant: VariantRow;
    op: MutationOp | null;
    lineage: string[];
    alpha: number | null;
    files: string[];
  }>;
  /** Submit a held-out winner to the inbox (D12/D13). Refuses without a recorded win. */
  send(idOrPrefix: string, req: SendRequest): Promise<HarnessSubmission>;
  /** Submit a root/admitted variant of `personalityId` as a restore candidate (D20). */
  restore(personalityId: string, idOrPrefix: string): Promise<HarnessSubmission>;
  diff(
    idOrPrefix: string,
    otherIdOrPrefix?: string,
  ): Promise<{
    a: string;
    b: string;
    changed: string[];
    files: Array<{ path: string; before: string | null; after: string | null }>;
  }>;
  close(): void;
}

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

  async function open(): Promise<{ archive: SQLiteEvolutionArchive; blobs: VariantBlobsType }> {
    if (archive === null || blobs === null) {
      const dbPath = join(dataDir, EVOLUTION_DB_RELATIVE);
      await storage.mkdir(join(dataDir, 'learning', 'evolution'));
      archive = new SQLiteEvolutionArchive(dbPath);
      const root = join(dataDir, 'learning', 'evolution', 'blobs');
      await storage.mkdir(root);
      blobs = new VariantBlobs(new FsContentStore(root, storage));
    }
    return { archive, blobs };
  }

  /** D15: the optional hook, then the archive reconciled from the inbox's variant candidates. */
  async function reconcile(): Promise<void> {
    await deps.reconcilePromotions?.();
    if (deps.inbox) {
      const o = await open();
      await reconcilePromotions({ archive: o.archive, inbox: deps.inbox });
    }
  }

  /** Every method starts here: gate, then D15 reconcile, then open the archive. */
  async function begin(personalityId: string) {
    evolutionGate(deps.settings, personalityId, await deps.personalityKind(personalityId));
    await reconcile();
    return open();
  }

  async function beginAny() {
    if (!deps.settings.enabled) evolutionGate(deps.settings, '-', 'user');
    await reconcile();
    return open();
  }

  /** `VariantChecks` over the live constitution, unless a test replaced the port. */
  async function buildChecks(): Promise<VariantChecks> {
    if (deps.overrides?.checks) return deps.overrides.checks;
    const loaded = await loadConstitution(storage, dataDir);
    if (loaded.status === 'malformed') {
      throw new EthosError({
        code: 'CONFIG_INVALID',
        cause: `The constitution is malformed: ${loaded.error}`,
        action: 'Fix ~/.ethos/constitution.yaml (see safe-mode docs), then retry.',
      });
    }
    return createVariantChecks({
      storage,
      dataDir,
      constitution: loaded.constitution,
      workingDir: deps.workingDir,
      log: deps.log,
    });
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
      });
    }
    return {
      archive: a,
      blobs: b,
      readLive: createLivePersonalityReader({ storage, dataDir }),
      inbox: deps.inbox,
      checks: withChecks ? await buildChecks() : { validate: async () => ({ ok: true }) },
      textChecks: evolutionTextChecks,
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
    const matches: VariantRow[] = [];
    if (idOrPrefix.length >= MIN_PREFIX) {
      for (const pid of deps.settings.personalities) {
        for (const v of a.variants(pid)) if (v.id.startsWith(idOrPrefix)) matches.push(v);
      }
    }
    if (matches.length === 1 && matches[0]) return matches[0];
    throw new EthosError({
      code: 'INVALID_INPUT',
      cause:
        matches.length > 1
          ? `Variant prefix "${idOrPrefix}" matches ${matches.length} variants.`
          : `No variant matches "${idOrPrefix}".`,
      action: `Use a longer id (at least ${MIN_PREFIX} characters); see \`ethos harness tree <personality>\`.`,
    });
  }

  const alphaOf = (a: SQLiteEvolutionArchive, id: string): number | null =>
    a.latestAlpha(id, null)?.alpha ?? null;

  return {
    async init(personalityId) {
      const { archive: a, blobs: b } = await begin(personalityId);
      const readLive = createLivePersonalityReader({ storage, dataDir });
      const plan = await planRoot({ archive: a, blobs: b, readLive }, personalityId);
      await insertRoot(
        { archive: a, blobs: b, now: () => new Date().toISOString() },
        plan,
        personalityId,
        null,
      );
      return { personalityId, rootId: plan.liveId, epoch: plan.epoch, created: !plan.existed };
    },

    async climb(personalityId, req) {
      const { archive: a, blobs: b } = await begin(personalityId);
      const s = deps.settings;
      const runKey = `r${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
      const llm = deps.overrides?.mutator ? null : await deps.createLLM();
      const tracked = llm ? trackLlmCost(llm) : null;
      const readLive = createLivePersonalityReader({ storage, dataDir });
      const suite = makeSuite(personalityId, req, runKey, llm);
      const loopFactory: VariantLoopFactory<AgentLoop> =
        deps.overrides?.loopFactory ??
        (async (variant) => {
          const handle = await createVariantLoop(deps.wiringConfig, variant, {
            dataDir,
            workingDir: deps.workingDir,
          });
          return { loop: handle.loop, runOptions: handle.runOptions, dispose: handle.dispose };
        });
      const checks = await buildChecks();
      const mutator =
        deps.overrides?.mutator ??
        createVariantMutator(tracked?.llm as LLMProvider, {
          ...(s.mutatorModel ? { modelOverride: s.mutatorModel } : {}),
          ...(req.signal ? { abortSignal: req.signal } : {}),
          onRefusal: (r) => deps.log.warn('harness: mutator refusal', { code: r.code }),
          onError: (err) => deps.log.warn('harness: mutator error', { err: String(err) }),
        });

      // D17: scores are comparable only under equal models and scorer; both feed the context hash.
      const context = await contextPartsFor(personalityId);
      try {
        return await runClimb(
          {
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
            acquireLock: (pid) => acquireEvolutionLock(dataDir, pid),
            ...(tracked ? { mutatorCostUsd: () => tracked.costUsd() } : {}),
            onError: (err) => deps.log.warn('harness: engine error', { err: String(err) }),
          },
          {
            personalityId,
            generations: req.generations ?? s.maxGenerations,
            maxCostUsdPerRun: req.budgetUsd ?? s.maxCostUsdPerRun,
            maxCostUsdPerGeneration: Math.min(
              s.maxCostUsdPerGeneration,
              req.budgetUsd ?? Number.POSITIVE_INFINITY,
            ),
            maxTrainTasks: s.maxTrainTasks,
            patience: s.patience,
            heldoutMinDelta: s.heldout.minDelta,
            maxHeldoutQueriesPerVersion: s.heldout.maxQueriesPerVersion,
            ...(req.signal ? { signal: req.signal } : {}),
          },
        );
      } finally {
        try {
          await storage.remove(evolutionScratchDir(dataDir, runKey), { recursive: true });
        } catch (err) {
          deps.log.warn('harness: scratch cleanup failed', { err: String(err) });
        }
      }
    },

    async status(personalityId) {
      const { archive: a } = await begin(personalityId);
      const rows = a.variants(personalityId);
      const counts: Record<string, number> = {};
      for (const r of rows) counts[r.status] = (counts[r.status] ?? 0) + 1;
      let bestId: string | null = null;
      let bestAlpha: number | null = null;
      for (const r of rows) {
        const alpha = alphaOf(a, r.id);
        if (
          (r.status === 'root' || r.status === 'admitted') &&
          alpha !== null &&
          (bestAlpha === null || alpha > bestAlpha)
        ) {
          bestId = r.id;
          bestAlpha = alpha;
        }
      }
      return {
        personalityId,
        live: a.live(personalityId),
        variants: rows.length,
        epochs: new Set(rows.map((r) => r.epoch)).size,
        counts,
        bestId,
        bestAlpha,
      };
    },

    async tree(personalityId) {
      const { archive: a } = await begin(personalityId);
      const rows = a.variants(personalityId);
      const liveId = a.live(personalityId);
      const known = new Set(rows.map((r) => r.id));
      const kids = new Map<string | null, VariantRow[]>();
      for (const r of rows) {
        const key = r.parentId !== null && known.has(r.parentId) ? r.parentId : null;
        kids.set(key, [...(kids.get(key) ?? []), r]);
      }
      const nodes: TreeNode[] = [];
      const walk = (parent: string | null, depth: number): void => {
        for (const r of kids.get(parent) ?? []) {
          nodes.push({
            id: r.id,
            parentId: r.parentId,
            depth,
            status: r.status,
            statusReason: r.statusReason,
            epoch: r.epoch,
            opKind: r.op?.kind ?? null,
            alpha: alphaOf(a, r.id),
            promotionState: r.promotionState,
            live: r.id === liveId,
          });
          walk(r.id, depth + 1);
        }
      };
      walk(null, 0);
      return { personalityId, nodes };
    },

    async show(idOrPrefix) {
      const { archive: a, blobs: _b } = await beginAny();
      const variant = await resolveGated(a, idOrPrefix);
      return {
        variant,
        op: variant.op,
        lineage: a.lineage(variant.id).map((v) => v.id),
        alpha: alphaOf(a, variant.id),
        files: Object.entries(variant.manifest)
          .filter(([, h]) => h !== null)
          .map(([p]) => p)
          .sort(),
      };
    },

    async send(idOrPrefix, req) {
      const { archive: a, blobs: b } = await beginAny();
      const variant = await resolveGated(a, idOrPrefix);
      const pid = variant.personalityId;
      const ref = await makeSuite(pid, req, 'send', null).resolve(pid);
      if (ref === null) {
        throw new EthosError({
          code: 'CONFIG_MISSING',
          cause: `No eval suite found for "${pid}".`,
          action: 'Pass --tasks and --expected: the win is checked against the current suite.',
        });
      }
      const current = {
        contextHash: contextHash(ref, 'heldout', await contextPartsFor(pid)),
        suiteVersion: ref.version,
      };
      const r = await submitContender(await promotionDeps(a, b, false), variant.id, current);
      return submission(
        r,
        (cid) =>
          `ethos learning approve ${cid} --override "held-out win recorded by ethos harness"`,
      );
    },

    async restore(personalityId, idOrPrefix) {
      const { archive: a, blobs: b } = await begin(personalityId);
      const variant = resolveVariant(a, idOrPrefix);
      if (variant.personalityId !== personalityId) {
        throw new EthosError({
          code: 'INVALID_INPUT',
          cause: `Variant ${variant.id.slice(0, 12)} belongs to "${variant.personalityId}", not "${personalityId}".`,
          action: `Use \`ethos harness restore ${variant.personalityId} ${variant.id.slice(0, 12)}\`.`,
        });
      }
      const r = await submitRestore(await promotionDeps(a, b, true), variant.id);
      return submission(
        r,
        (cid) => `ethos learning approve ${cid} --override "restore ancestor ${variant.id}"`,
      );
    },

    async diff(idOrPrefix, otherIdOrPrefix) {
      const { archive: a, blobs: b } = await beginAny();
      const right = await resolveGated(a, idOrPrefix);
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
        });
      }
      const changed = manifestDiff(
        { personalityId: left.personalityId, files: left.manifest },
        { personalityId: right.personalityId, files: right.manifest },
      );
      const [before, after] = await Promise.all([b.load(left.manifest), b.load(right.manifest)]);
      return {
        a: left.id,
        b: right.id,
        changed,
        files: changed.map((path) => ({
          path,
          before: before[path] ?? null,
          after: after[path] ?? null,
        })),
      };
    },

    close() {
      archive?.close();
      archive = null;
      blobs = null;
    },
  };
}
