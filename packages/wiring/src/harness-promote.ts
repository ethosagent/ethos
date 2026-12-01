// The `variant` ports of `PromoteDeps` (plan 05 D14): `checkVariant`, `definitionBytes`, `soulExpression`.
//
// `promoteVariant` (extensions/learning-inbox/src/promote-variant.ts) is port-driven so learning-inbox
// stays free of the archive, the registry and the constitution. This file binds them:
//   - `checkVariant` re-runs today's surface and loader checks (`checkVariantToday`) against the
//     archived variant, and refuses a candidate whose files are not byte-equal to the archived blobs
//     (a hand-edited candidate never promotes). Pinned by `__tests__/harness-promote.test.ts`.
//   - `definitionBytes` is `FilePersonalityRegistry.writeDefinitionBytes` (hash-checked, atomic);
//     a `DefinitionChangedError` becomes `ok: false` so promote reports `stale`.
//   - `soulExpression` is `parseLivingSoul(md).expression`; the write itself is `evolveExpression`.
// A host whose `expressions` has no `writeDefinitionBytes` (a test double, the chat pending-skills
// port) gets NO variant ports, and a `variant` candidate is refused `not_promotable` there.

import { join } from 'node:path';
import { FsContentStore } from '@ethosagent/cas-fs';
import { loadConstitution } from '@ethosagent/constitution';
import {
  checkVariantToday,
  EVOLUTION_DB_RELATIVE,
  planRoot,
  SQLiteEvolutionArchive,
  VariantBlobs,
  type VariantChecks,
} from '@ethosagent/harness-evolution';
import type { PromoteDeps } from '@ethosagent/learning-inbox';
import { DefinitionChangedError, parseLivingSoul } from '@ethosagent/personalities';
import type { Logger, Storage } from '@ethosagent/types';
import { createLivePersonalityReader, createVariantChecks, evolutionTextChecks } from './evolution';

export interface VariantPromoteContext {
  storage: Storage;
  dataDir: string;
  /** The registry (`ExpressionRevisions`); it must also expose `writeDefinitionBytes` for variants. */
  expressions: object;
  /** Replaces the loader/constitution check (tests). */
  variantChecks?: VariantChecks;
  workingDir?: string;
}

interface DefinitionWriter {
  writeDefinitionBytes(
    id: string,
    file: 'toolset.yaml' | 'config.yaml',
    bytes: string,
    opts: { expectedHash?: string },
  ): Promise<unknown>;
}

function hasDefinitionWriter(x: object): x is DefinitionWriter {
  return 'writeDefinitionBytes' in x && typeof x.writeDefinitionBytes === 'function';
}

const QUIET_LOG: Logger = {
  debug() {},
  info() {},
  warn() {},
  error() {},
  child() {
    return QUIET_LOG;
  },
};

export type VariantPromotePorts = Pick<
  PromoteDeps,
  'checkVariant' | 'definitionBytes' | 'soulExpression'
>;

export function variantPromotePorts(ctx: VariantPromoteContext): VariantPromotePorts {
  const registry = ctx.expressions;
  if (!hasDefinitionWriter(registry)) return {};
  const { storage, dataDir } = ctx;

  async function checks(): Promise<VariantChecks | string> {
    if (ctx.variantChecks) return ctx.variantChecks;
    const loaded = await loadConstitution(storage, dataDir);
    if (loaded.status === 'malformed') return `the constitution is malformed: ${loaded.error}`;
    return createVariantChecks({
      storage,
      dataDir,
      constitution: loaded.constitution,
      workingDir: ctx.workingDir ?? process.cwd(),
      log: QUIET_LOG,
    });
  }

  return {
    soulExpression: (md) => parseLivingSoul(md).expression,

    definitionBytes: {
      async write(id, file, bytes, opts) {
        try {
          await registry.writeDefinitionBytes(id, file, bytes, opts);
          return { ok: true };
        } catch (err) {
          if (err instanceof DefinitionChangedError) {
            return { ok: false, reason: 'the live file changed' };
          }
          throw err;
        }
      },
    },

    async checkVariant({ personalityId, variantId, files }) {
      const dbPath = join(dataDir, EVOLUTION_DB_RELATIVE);
      if (!(await storage.exists(dbPath))) return { ok: false, reason: 'no evolution archive' };
      const archive = new SQLiteEvolutionArchive(dbPath);
      try {
        const variant = archive.getVariant(variantId);
        if (!variant || variant.personalityId !== personalityId) {
          return { ok: false, reason: `variant ${variantId} is not in the archive` };
        }
        if (variant.status !== 'admitted' && variant.status !== 'root') {
          return { ok: false, reason: `variant is ${variant.status}` };
        }
        const blobs = new VariantBlobs(
          new FsContentStore(join(dataDir, 'learning', 'evolution', 'blobs'), storage),
        );
        const full = await blobs.load(variant.manifest);
        for (const f of files) {
          const archived = full[f.rel] ?? null;
          const same = f.action === 'write' ? archived === (f.content ?? null) : archived === null;
          if (!same) return { ok: false, reason: `${f.rel} differs from the archived variant` };
        }
        const checker = await checks();
        if (typeof checker === 'string') return { ok: false, reason: checker };
        const plan = await planRoot(
          { archive, blobs, readLive: createLivePersonalityReader({ storage, dataDir }) },
          personalityId,
        );
        return await checkVariantToday(
          { archive, blobs, checks: checker, textChecks: evolutionTextChecks },
          variant,
          plan,
          full,
        );
      } finally {
        archive.close();
      }
    },
  };
}
