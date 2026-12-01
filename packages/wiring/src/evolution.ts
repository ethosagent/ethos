// Composition-root half of harness evolution (plan 05, Tasks B2 and B3).
//
// `@ethosagent/harness-evolution` may not import core, the constitution, skills or the loader
// (plan 05 Global Constraints); this module is where those meet its ports.
//
//   - `createVariantLoop`   — one isolated, dry-run loop for a variant (`VariantLoopFactory`).
//   - `createVariantChecks` — `VariantChecks.validate`: does the child load as a personality?
//
// Enforcers, by guarantee (rule 12):
//   - evaluation never writes ........ `OverlayStorage` write methods
//                                       (extensions/learning-inbox/src/overlay-storage.ts), pinned by
//                                       `__tests__/variant-isolation.test.ts`
//   - evaluation never executes tools  `VariantRunOptions.dryRun` → `DefaultToolRegistry.executeParallel`
//                                       (packages/core/src/tool-registry.ts). `createVariantLoop` wraps
//                                       `loop.run` so the variant's `runOptions` are spread LAST: a
//                                       caller cannot turn `dryRun` off (variant-isolation.test.ts)
//   - shadows stay in the personality dir  `createVariantLoop` refuses any shadow outside
//                                       `variant.personalityDir` with `BoundaryError`
//                                       (variant-isolation.test.ts)
//   - child loads as a valid personality `createVariantChecks` below, pinned by `__tests__/variant-checks.test.ts`
//   - no new `AgentLoop.run` site ..... this file calls none directly: the wrapper delegates to the
//                                       loop's own bound `run`, and evaluation goes through `EvalRunner`
//                                       (audience census: packages/core/src/__tests__/audience-census.test.ts)
//
// LIMITATIONS (not enforced here): the overlay cannot stop raw SQLite or the network (replay.ts
// `REPLAY_LIMITATIONS`); that is why variant evaluation is dry-run only until sandboxes (plan 05 H1).
// Live MCP servers start during variant loop construction, exactly as in replay (the overlay does
// not reach them). Variant usage is metered as `learning_replay` (build-agent-loop.ts ~1252) until
// the F1 metrics land.

import { dirname, join, resolve, sep } from 'node:path';
import { enforceConstitution } from '@ethosagent/constitution';
import type {
  MaterializedVariant,
  VariantCheckResult,
  VariantChecks,
  VariantRunOptions,
} from '@ethosagent/harness-evolution';
import { FilePersonalityRegistry } from '@ethosagent/personalities';
import { checkSkillFrontmatter, vetPromotedSkill } from '@ethosagent/skills';
import { InMemoryStorage } from '@ethosagent/storage-fs';
import {
  BoundaryError,
  type Constitution,
  ConstitutionViolationError,
  type Logger,
  type Storage,
} from '@ethosagent/types';
import type { CreateAgentLoopResult, WiringConfig } from './index';
import {
  type CreateReplayLoopOptions,
  createReplayLoop,
  REPLAY_RUN_OPTIONS,
} from './learning-replay';

/** Cap on tool calls a dry run plans per turn (same value the replay tests use). */
export const VARIANT_DRY_RUN_MAX_TOOL_CALLS = 8;

export type CreateVariantLoopOptions = Omit<CreateReplayLoopOptions, 'shadow'>;

export interface VariantLoopHandle extends CreateAgentLoopResult {
  runOptions: VariantRunOptions;
}

/**
 * One isolated loop for `variant`: `createReplayLoop` with the variant's whole shadow list
 * (SOUL.md, toolset.yaml, config.yaml, skills; `content: null` hides a file). Personality id,
 * memory scope and fs_reach stay identical to live, so the comparison measures only the files
 * (plan 05 D7). The caller disposes it. `loop.run` is wrapped so the variant's `runOptions`
 * (dryRun, cap, temperature) override whatever the caller passes: tools such as write_file and
 * terminal bypass the overlay, so dryRun must not depend on the caller.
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
  const runtime = await createReplayLoop(config, { ...opts, shadow: [...variant.shadows] });
  const runOptions: VariantRunOptions = {
    ...REPLAY_RUN_OPTIONS,
    dryRunMaxToolCalls: VARIANT_DRY_RUN_MAX_TOOL_CALLS,
  };
  const inner = runtime.loop.run.bind(runtime.loop);
  runtime.loop.run = (text, callerOpts) => inner(text, { ...callerOpts, ...runOptions });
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

  async function copyDir(from: string, to: InMemoryStorage): Promise<void> {
    await to.mkdir(from);
    for (const entry of await deps.storage.listEntries(from)) {
      const path = join(from, entry.name);
      if (entry.isDir) {
        await copyDir(path, to);
        continue;
      }
      const bytes = await deps.storage.readBytes(path);
      if (bytes !== null) await to.write(path, bytes);
    }
  }

  async function load(mem: InMemoryStorage, id: string) {
    const registry = new FilePersonalityRegistry(mem, deps.dataDir);
    await registry.loadFromDirectory(personalitiesDir);
    return { registry, warnings: registry.describe(id)?.configWarnings ?? [] };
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

      const dir = join(personalitiesDir, personalityId);
      if (!(await deps.storage.exists(dir))) {
        return { ok: false, code: 'loader', detail: `live personality dir missing: ${dir}` };
      }
      const mem = new InMemoryStorage();
      await copyDir(dir, mem);

      let baseline: string[];
      try {
        baseline = (await load(mem, personalityId)).warnings;
      } catch (err) {
        return { ok: false, code: 'loader', detail: `live personality does not load: ${msg(err)}` };
      }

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
      const added = loaded.warnings.filter((w) => !baseline.includes(w));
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

function msg(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
