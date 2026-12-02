// Composition-root half of harness evolution (plan 05, Tasks B2 and B3).
//
// `@ethosagent/harness-evolution` may not import core, the constitution, skills or the loader
// (plan 05 Global Constraints); this module is where those meet its ports.
//
//   - `createVariantLoop`   — one isolated loop for a variant (`VariantLoopFactory`), dry-run or sandbox.
//   - `createVariantChecks` — `VariantChecks.validate`: does the child load as a personality?
//
// Enforcers, by guarantee (rule 12):
//   - evaluation never writes ........ `OverlayStorage` write methods
//                                       (extensions/learning-inbox/src/overlay-storage.ts), pinned by
//                                       `__tests__/variant-isolation.test.ts` and, in sandbox mode,
//                                       `__tests__/variant-sandbox-mode.test.ts`
//   - `dry`: evaluation never executes tools  `VariantRunOptions.dryRun` → `DefaultToolRegistry.executeParallel`
//                                       (packages/core/src/tool-registry.ts). `createVariantLoop` passes
//                                       `forcedRunOptions` to `createReplayLoop` (learning-replay.ts), which
//                                       spreads them LAST: a caller cannot turn `dryRun` off
//                                       (variant-isolation.test.ts)
//   - `sandbox`: evaluation executes tools only inside an attested sandbox backend
//                                       `sandboxEvalRefusal` (variant-sandbox.ts: `isStrictAttestation` on the
//                                       exec route's backend) refuses before a loop is returned; then
//                                       `confineToSandbox` lets only `SANDBOX_EVAL_EXEC_TOOLS` run (re-checked
//                                       per batch) and stubs every other tool with `dryRun: true`
//                                       (variant-sandbox-mode.test.ts)
//   - shadows stay in the personality dir  `createVariantLoop` refuses any shadow outside
//                                       `variant.personalityDir` with `BoundaryError`
//                                       (variant-isolation.test.ts)
//   - child loads as a valid personality `createVariantChecks` below, pinned by `__tests__/variant-checks.test.ts`
//   - no new `AgentLoop.run` site ..... this file calls none directly: the wrapper delegates to the
//                                       loop's own bound `run`, and evaluation goes through `EvalRunner`
//                                       (audience census: packages/core/src/__tests__/audience-census.test.ts)
//
// LIMITATIONS (not enforced here): the overlay cannot stop raw SQLite or the network (replay.ts
// `REPLAY_LIMITATIONS`); that is why only exec tools run for real, and only in an attested sandbox.
// Live MCP servers start during variant loop construction, exactly as in replay (the overlay does
// not reach them). Variant model usage is metered as `learning_replay` (build-agent-loop.ts ~1252)
// until the F1 metrics land; sandbox compute is NOT counted in a variant's eval cost or the run
// budget (it is in the sandbox ledger, `sandboxes.db`), and an eval box is hibernated, not
// destroyed, at loop dispose (retention reaps it). In sandbox mode the dry-run tool-call cap does
// not apply (core applies `dryRunMaxToolCalls` only under `dryRun`). Today's
// `SandboxExecutionBackend.attest()` (extensions/execution-sandbox/src/backend.ts) is partial, so
// sandbox mode refuses with every built-in provider until a provider's confinement is attested.

import { dirname, join, resolve, sep } from 'node:path';
import type { EvolutionSettings } from '@ethosagent/config';
import { enforceConstitution, loadConstitution } from '@ethosagent/constitution';
import type { AgentLoop } from '@ethosagent/core';
import { EvalRunner } from '@ethosagent/eval-harness';
import type {
  EvalRunnerFactory,
  LivePersonality,
  MaterializedVariant,
  VariantCheckResult,
  VariantChecks,
  VariantRunOptions,
} from '@ethosagent/harness-evolution';
import { FilePersonalityRegistry } from '@ethosagent/personalities';
import { c2PatternCheck, shortPatternCheck } from '@ethosagent/safety-injection';
import { detectSecrets, redactString } from '@ethosagent/safety-redact';
import { checkSkillFrontmatter, vetPromotedSkill } from '@ethosagent/skills';
import { InMemoryStorage } from '@ethosagent/storage-fs';
import {
  assertSafeId,
  BoundaryError,
  type CompletionChunk,
  type Constitution,
  ConstitutionViolationError,
  type LLMProvider,
  type Logger,
  type Storage,
} from '@ethosagent/types';
import { acquireSentinelLock } from './backup/sentinel-lock';
import type { CreateAgentLoopResult, WiringConfig } from './index';
import {
  type CreateReplayLoopOptions,
  createReplayLoop,
  REPLAY_RUN_OPTIONS,
} from './learning-replay';
import { confineToSandbox, sandboxEvalRefusal, sandboxNotAttestedError } from './variant-sandbox';

/** Cap on tool calls a dry run plans per turn (same value the replay tests use). */
const VARIANT_DRY_RUN_MAX_TOOL_CALLS = 8;

export type CreateVariantLoopOptions = Omit<
  CreateReplayLoopOptions,
  'shadow' | 'forcedRunOptions' | 'sandboxBookkeeping'
> & {
  /** `evolution.evalMode`; absent → `dry`. */
  evalMode?: EvolutionSettings['evalMode'];
};

export interface VariantLoopHandle extends CreateAgentLoopResult {
  runOptions: VariantRunOptions;
}

/**
 * One isolated loop for `variant`: `createReplayLoop` with the variant's whole shadow list
 * (SOUL.md, toolset.yaml, config.yaml, skills; `content: null` hides a file). Personality id,
 * memory scope and fs_reach stay identical to live, so the comparison measures only the files
 * (plan 05 D7). The caller disposes it. The variant's `runOptions` (dryRun, cap, temperature)
 * are `forcedRunOptions` of the replay loop: they override whatever the caller passes, because
 * tools such as write_file and terminal bypass the overlay.
 *
 * `evalMode: 'sandbox'` (plan 05 H1): `dryRun` is forced OFF, and the loop is returned only when
 * the variant personality's exec route is an attested sandbox (`sandboxEvalRefusal`); otherwise it
 * is disposed before any turn runs and the call throws `sandbox_not_attested`.
 */
export async function createVariantLoop(
  config: WiringConfig,
  variant: MaterializedVariant,
  opts: CreateVariantLoopOptions,
): Promise<VariantLoopHandle> {
  const root = resolve(variant.personalityDir) + sep;
  for (const shadow of variant.shadows) {
    if (!resolve(shadow.path).startsWith(root)) {
      throw new BoundaryError(
        'write',
        shadow.path,
        [variant.personalityDir],
        'variant shadow outside personality dir',
      );
    }
  }
  const { evalMode = 'dry', ...replayOpts } = opts;
  const sandbox = evalMode === 'sandbox';
  const runOptions: VariantRunOptions = {
    ...REPLAY_RUN_OPTIONS,
    ...(sandbox ? { dryRun: false } : {}),
    dryRunMaxToolCalls: VARIANT_DRY_RUN_MAX_TOOL_CALLS,
  };
  const runtime = await createReplayLoop(config, {
    ...replayOpts,
    shadow: [...variant.shadows],
    forcedRunOptions: runOptions,
    ...(sandbox ? { sandboxBookkeeping: true } : {}),
  });
  if (sandbox) {
    try {
      const route = await runtime.executionRouteFor(variant.personalityId);
      const refusal = sandboxEvalRefusal(route, runtime.sandbox.workloads);
      if (refusal !== null) throw sandboxNotAttestedError(variant.personalityId, refusal);
      confineToSandbox(runtime.toolRegistry, {
        route: runtime.executionRouteFor,
        workloads: runtime.sandbox.workloads,
        personalityId: variant.personalityId,
      });
    } catch (err) {
      await runtime.dispose();
      throw err;
    }
  }
  return Object.assign(runtime, { runOptions });
}

export interface VariantChecksDeps {
  /** Where the live personality dir is read from. Never written. */
  storage: Storage;
  /** `~/.ethos` (or `ETHOS_STATE_DIR`). */
  dataDir: string;
  constitution: Constitution;
  workingDir: string;
  log: Logger;
}

const SKILL_RE = /^skills\/.+\.md$/;

/**
 * `VariantChecks.validate`: copy the live personality dir into an `InMemoryStorage` at the same
 * absolute paths, load it (baseline), apply the child's files, load it again through a fresh
 * `FilePersonalityRegistry`, and compare. A child is refused when the loader fails, when it adds a
 * config warning the live personality did not have, when `enforceConstitution` throws, or when a
 * skill fails `checkSkillFrontmatter` / `vetPromotedSkill`.
 */
export function createVariantChecks(deps: VariantChecksDeps): VariantChecks {
  const personalitiesDir = join(deps.dataDir, 'personalities');

  interface Snapshot {
    dirs: string[];
    files: Array<[string, Uint8Array]>;
  }

  async function snapshotDir(from: string, into: Snapshot): Promise<void> {
    into.dirs.push(from);
    for (const entry of await deps.storage.listEntries(from)) {
      const path = join(from, entry.name);
      if (entry.isDir) {
        await snapshotDir(path, into);
        continue;
      }
      const bytes = await deps.storage.readBytes(path);
      if (bytes !== null) into.files.push([path, bytes]);
    }
  }

  async function restore(snap: Snapshot): Promise<InMemoryStorage> {
    const mem = new InMemoryStorage();
    for (const dir of snap.dirs) await mem.mkdir(dir);
    for (const [path, bytes] of snap.files) await mem.write(path, bytes);
    return mem;
  }

  async function load(mem: InMemoryStorage, id: string) {
    const registry = new FilePersonalityRegistry(mem, deps.dataDir);
    await registry.loadFromDirectory(personalitiesDir);
    return { registry, warnings: registry.describe(id)?.configWarnings ?? [] };
  }

  type Baseline = { ok: true; snap: Snapshot; warnings: string[] } | { ok: false; detail: string };

  // One live copy and one baseline load per personality for the life of this checker (one climb or
  // one promote check): the live dir is not written meanwhile, and every child starts from a fresh
  // in-memory copy of the snapshot. Pinned by `__tests__/variant-checks.test.ts`.
  const baselines = new Map<string, Promise<Baseline>>();

  async function loadBaseline(personalityId: string): Promise<Baseline> {
    const dir = join(personalitiesDir, personalityId);
    if (!(await deps.storage.exists(dir))) {
      return { ok: false, detail: `live personality dir missing: ${dir}` };
    }
    const snap: Snapshot = { dirs: [], files: [] };
    await snapshotDir(dir, snap);
    try {
      return {
        ok: true,
        snap,
        warnings: (await load(await restore(snap), personalityId)).warnings,
      };
    } catch (err) {
      return { ok: false, detail: `live personality does not load: ${msg(err)}` };
    }
  }

  return {
    async validate({ personalityId, files }): Promise<VariantCheckResult> {
      for (const [rel, text] of Object.entries(files)) {
        if (text === null || !SKILL_RE.test(rel)) continue;
        const fm = checkSkillFrontmatter(text);
        if (!fm.ok) return { ok: false, code: 'skill_frontmatter', detail: `${rel}: ${fm.error}` };
        const vetted = vetPromotedSkill(text);
        if (!vetted.ok) return { ok: false, code: 'skill_vet', detail: `${rel}: ${vetted.error}` };
      }

      let pending = baselines.get(personalityId);
      if (!pending) {
        pending = loadBaseline(personalityId);
        baselines.set(personalityId, pending);
      }
      const baseline = await pending;
      if (!baseline.ok) return { ok: false, code: 'loader', detail: baseline.detail };

      const dir = join(personalitiesDir, personalityId);
      const mem = await restore(baseline.snap);
      for (const [rel, text] of Object.entries(files)) {
        const path = join(dir, rel);
        if (text === null) {
          if (await mem.exists(path)) await mem.remove(path);
          continue;
        }
        await mem.mkdir(dirname(path));
        await mem.write(path, text);
      }

      let loaded: Awaited<ReturnType<typeof load>>;
      try {
        loaded = await load(mem, personalityId);
      } catch (err) {
        return { ok: false, code: 'loader', detail: msg(err) };
      }
      const added = loaded.warnings.filter((w) => !baseline.warnings.includes(w));
      if (added.length > 0) return { ok: false, code: 'config_warning', detail: added.join('; ') };

      const cfg = loaded.registry.get(personalityId);
      if (!cfg) return { ok: false, code: 'loader', detail: 'personality did not load' };
      try {
        enforceConstitution({
          constitution: deps.constitution,
          personalities: [cfg],
          ethosHome: deps.dataDir,
          workingDir: deps.workingDir,
          log: deps.log,
        });
      } catch (err) {
        if (err instanceof ConstitutionViolationError) {
          return { ok: false, code: 'constitution', detail: err.message };
        }
        throw err;
      }
      return { ok: true };
    },
  };
}

export interface BuildVariantChecksDeps {
  storage: Storage;
  dataDir: string;
  workingDir: string;
  log: Logger;
}

/**
 * `createVariantChecks` over the live constitution. A malformed constitution is returned, not
 * thrown, so each caller keeps its own error shape (`createHarness` throws `EthosError`,
 * `variantPromotePorts` returns a refusal reason).
 */
export async function buildVariantChecks(
  deps: BuildVariantChecksDeps,
): Promise<{ ok: true; checks: VariantChecks } | { ok: false; error: string }> {
  const loaded = await loadConstitution(deps.storage, deps.dataDir);
  if (loaded.status === 'malformed') return { ok: false, error: loaded.error };
  return { ok: true, checks: createVariantChecks({ ...deps, constitution: loaded.constitution }) };
}

function msg(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

// ---------------------------------------------------------------------------
// Task C4/C5 composition: lock, read-only live reader, text checks, eval runner, cost tracking.
// ---------------------------------------------------------------------------

const EVOLUTION_LOCK_MARKER = 'evolution_lock_held';

/** `<dataDir>/learning/evolution/<personalityId>.lock`: one run per personality (plan 05 D5). */
export function evolutionLockPath(dataDir: string, personalityId: string): string {
  assertSafeId(personalityId, 'personality id');
  return join(dataDir, 'learning', 'evolution', `${personalityId}.lock`);
}

/**
 * The evolution run lock: one attempt (`timeoutMs: 0`, a second run must not queue behind the
 * first). Resolves to `{ release }`, or `null` when a live run holds it. The protocol is
 * `acquireSentinelLock` (packages/wiring/src/backup/sentinel-lock.ts:195): a dead holder is taken
 * over, a live one is never. Pinned by `__tests__/harness-lock.test.ts`.
 */
export async function acquireEvolutionLock(
  dataDir: string,
  personalityId: string,
): Promise<{ release(): Promise<void> } | null> {
  const r = await acquireEvolutionLockOrHolder(dataDir, personalityId);
  return 'release' in r ? r : null;
}

/**
 * `acquireEvolutionLock`, but a refusal names the live holder: `{ heldBy }` is its pid (null when
 * the lock file body was unreadable). `ethos harness run` shows it so "is anything running?" is
 * answerable (`harness.test.ts` "second concurrent run refuses with the holder pid").
 */
export async function acquireEvolutionLockOrHolder(
  dataDir: string,
  personalityId: string,
): Promise<{ release(): Promise<void> } | { heldBy: number | null }> {
  try {
    const release = await acquireSentinelLock({
      lockPath: evolutionLockPath(dataDir, personalityId),
      timeoutMs: 0,
      retryMs: 50,
      unreadableStaleMs: 60_000,
      refusal: (pid) => `${EVOLUTION_LOCK_MARKER}:${pid ?? ''}`,
    });
    return { release: async () => release() };
  } catch (err) {
    if (err instanceof Error && err.message.startsWith(`${EVOLUTION_LOCK_MARKER}:`)) {
      const pid = Number(err.message.slice(EVOLUTION_LOCK_MARKER.length + 1));
      return { heldBy: Number.isSafeInteger(pid) && pid > 0 ? pid : null };
    }
    throw err;
  }
}

const SKILL_FILE = /\.md$/;

/**
 * Read-only reader of the live mutable surface (SOUL.md, toolset.yaml, config.yaml, skills/*.md).
 * Takes a `Storage` and calls only `read`, `exists` and `list`: the engine's only view of the live
 * dir, and it cannot write.
 */
export function createLivePersonalityReader(deps: {
  storage: Pick<Storage, 'read' | 'exists' | 'list'>;
  dataDir: string;
}): (personalityId: string) => Promise<LivePersonality> {
  return async (personalityId) => {
    const dir = join(deps.dataDir, 'personalities', personalityId);
    const files: Record<string, string | null> = {};
    for (const rel of ['SOUL.md', 'toolset.yaml', 'config.yaml']) {
      files[rel] = await deps.storage.read(join(dir, rel));
    }
    const skillsDir = join(dir, 'skills');
    const hasSkillsDir = await deps.storage.exists(skillsDir);
    if (hasSkillsDir) {
      for (const name of (await deps.storage.list(skillsDir)).sort()) {
        if (!SKILL_FILE.test(name)) continue;
        files[`skills/${name}`] = await deps.storage.read(join(skillsDir, name));
      }
    }
    return { dir, files, hasSkillsDir };
  };
}

/** The repo's scanners behind the engine's two text ports (secret scanner, injection patterns). */
export const evolutionTextChecks = {
  secrets: (text: string): boolean => detectSecrets(text).length > 0,
  injection: (text: string): boolean =>
    c2PatternCheck(text).containsInstructions || shortPatternCheck(text).containsInstructions,
};

/** The repo's redactor, passed to `buildMutatorInput` and `JsonlSplitSource`. */
export const evolutionRedact = (text: string): string => redactString(text);

/** `<dataDir>/learning/evolution/runs/<runId>`: per-run scratch for eval output (never analysed). */
export function evolutionScratchDir(dataDir: string, runId: string): string {
  assertSafeId(runId, 'run id');
  return join(dataDir, 'learning', 'evolution', 'runs', runId);
}

/**
 * Binds `JsonlSplitSource`'s runner factory to `EvalRunner`. `EvalRunner` writes every task's full
 * prompt and response (held-out included) to its `outputPath`, so the path is ALWAYS a scratch file
 * under `evolutionScratchDir`, never the `<tasks>.eval.jsonl` default that skill-evolver's
 * `analyzeEvalOutput` reads. Pinned by `__tests__/harness-eval-scratch.test.ts`.
 */
/** The runner's default scorer, and the version string that enters the context hash (D17). */
const EVOLUTION_DEFAULT_SCORER = 'contains' as const;
export const EVOLUTION_SCORER_VERSION = `${EVOLUTION_DEFAULT_SCORER}@1`;

export function createVariantEvalRunnerFactory(deps: {
  storage: Storage;
  dataDir: string;
  runId: string;
  llmProvider?: LLMProvider;
}): EvalRunnerFactory<AgentLoop> {
  const scratch = evolutionScratchDir(deps.dataDir, deps.runId);
  let seq = 0;
  return ({ loop, runOptions, concurrency, onTaskResult }) => {
    const outputPath = join(scratch, `eval-${++seq}.jsonl`);
    const runner = new EvalRunner(loop, {
      concurrency,
      outputPath,
      defaultScorer: EVOLUTION_DEFAULT_SCORER,
      storage: deps.storage,
      runId: `${deps.runId}-${seq}`,
      runOptions,
      onTaskResult,
      ...(deps.llmProvider ? { llmProvider: deps.llmProvider } : {}),
    });
    return {
      async run(tasks, expected) {
        await deps.storage.mkdir(scratch);
        return runner.run(tasks, expected);
      },
    };
  };
}

/** Sums `usage.estimatedCostUsd` over every call: the mutator's spend, for the run budget. */
export function trackLlmCost(llm: LLMProvider): { llm: LLMProvider; costUsd(): number } {
  let total = 0;
  const wrapped = Object.create(llm) as LLMProvider;
  wrapped.complete = async function* (messages, tools, options) {
    for await (const chunk of llm.complete(messages, tools, options)) {
      if ((chunk as CompletionChunk).type === 'usage' && chunk.type === 'usage') {
        total += chunk.usage.estimatedCostUsd;
      }
      yield chunk;
    }
  };
  return { llm: wrapped, costUsd: () => total };
}
