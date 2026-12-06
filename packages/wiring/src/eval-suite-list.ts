// `ethos eval suite list` (plan 02 F5): every built-in and user suite by id, with task counts and
// whether its personality is installed. Moved out of `eval-run.ts` to keep it under the source-size
// cap; `eval-run.ts` re-exports it. Pinned by `__tests__/eval-suite-list.test.ts`.

import { join } from 'node:path';
import { ethosDir } from '@ethosagent/config';
import { loadSuite } from '@ethosagent/eval-harness';
import { createPersonalityRegistry, type FilePersonalityRegistry } from '@ethosagent/personalities';
import { FsStorage } from '@ethosagent/storage-fs';
import type { Storage } from '@ethosagent/types';
import {
  isPublicSuiteId,
  notImportedMessage,
  PUBLIC_SUITES,
  publicSuiteStatus,
  resolvePublicSuite,
} from './eval-public-suites';
import { builtinSuitesDirOn, type SuiteRoots } from './eval-run';

/** One suite as `ethos eval suite list` shows it (plan 02 F5). */
export interface EvalSuiteListing {
  suiteId: string;
  /**
   * `builtin` (`evals/suites`, wins on an id clash, D2), `user` (`<dataDir>/evals/suites`) or
   * `public` (an imported external dataset, `eval-public-suites.ts`).
   */
  source: 'builtin' | 'user' | 'public';
  /** `null` when the suite does not load. */
  personality: string | null;
  version: string | null;
  tasks: { train: number; heldout: number };
  /** Known to the personality registry (built-in or installed), as `runEvalSuite` requires. */
  personalityInstalled: boolean;
  /** The first load error, when the suite does not load. */
  loadError?: string;
  /** Facts that do not stop the suite loading or running, e.g. an ignored colliding directory. */
  notes?: string[];
  /** Import state of a `public` suite. */
  public?: { imported: boolean; revision: string; instances: number; importedAt: string | null };
}

/** The note on a public suite's row when a user directory with its id is ignored. */
export const PUBLIC_ID_COLLISION_NOTE =
  'a user directory with this id is ignored (reserved public suite id)';

export async function suiteDirs(storage: Storage, root: string | undefined): Promise<string[]> {
  if (root === undefined || !(await storage.exists(root))) return [];
  const ids: string[] = [];
  for (const entry of await storage.listEntries(root)) {
    if (!entry.isDir || entry.name.startsWith('.')) continue;
    if (await storage.exists(join(root, entry.name, 'suite.yaml'))) ids.push(entry.name);
  }
  return ids;
}

/** Every built-in and user suite, by id; a suite that does not load is listed with `loadError`. */
export async function listEvalSuitesWith(env: SuiteRoots): Promise<EvalSuiteListing[]> {
  const { storage, dataDir } = env;
  const userRoot = join(dataDir, 'evals', 'suites');
  const roots = new Map<string, { root: string; source: 'builtin' | 'user' }>();
  for (const id of await suiteDirs(storage, env.builtinSuitesDir)) {
    if (env.builtinSuitesDir !== undefined) {
      roots.set(id, { root: env.builtinSuitesDir, source: 'builtin' });
    }
  }
  for (const id of await suiteDirs(storage, userRoot)) {
    if (!roots.has(id)) roots.set(id, { root: userRoot, source: 'user' });
  }
  // Built on first use: a listing with no loadable suite and no import never loads personalities.
  let registryLoad: Promise<PersonalityLookup> | undefined;
  const registry = (): Promise<PersonalityLookup> => {
    registryLoad ??= (async () => {
      const built = await createPersonalityRegistry({ storage, userPersonalitiesDir: dataDir });
      await built.loadFromDirectory(join(dataDir, 'personalities'));
      return built;
    })();
    return registryLoad;
  };
  const out: EvalSuiteListing[] = [];
  const ignoredDirs = new Set<string>();
  for (const [suiteId, { root, source }] of [...roots].sort(([a], [b]) => (a < b ? -1 : 1))) {
    // A dir with a public id is reserved and never loaded; it gets no row of its own (one row
    // per suiteId, 'a user dir named like a public suite is reserved and never loaded' in
    // eval-public-suites.test.ts). `publicListing` below carries the collision note instead.
    if (isPublicSuiteId(suiteId)) {
      ignoredDirs.add(suiteId);
      continue;
    }
    const bank = await loadSuite({ kind: 'dir', root, storage }, suiteId, { split: 'all' });
    const loaded = bank.suites[0];
    const first = bank.errors[0];
    if (loaded === undefined) {
      out.push({
        suiteId,
        source,
        personality: null,
        version: null,
        tasks: { train: 0, heldout: 0 },
        personalityInstalled: false,
        loadError: first ? `${first.file} ${first.path}: ${first.message}` : 'no manifest',
      });
      continue;
    }
    const personality = loaded.manifest.personality;
    out.push({
      suiteId,
      source,
      personality,
      version: loaded.manifest.version,
      tasks: {
        train: loaded.tasks.filter((t) => t.split === 'train').length,
        heldout: loaded.tasks.filter((t) => t.split === 'heldout').length,
      },
      personalityInstalled: Boolean((await registry()).describe(personality)),
      ...(first !== undefined
        ? { loadError: `${first.file} ${first.path}: ${first.message}` }
        : {}),
    });
  }
  for (const suiteId of Object.keys(PUBLIC_SUITES)) {
    out.push(await publicListing(env, registry, suiteId, ignoredDirs.has(suiteId)));
  }
  return out.sort((a, b) => (a.suiteId === b.suiteId ? 0 : a.suiteId < b.suiteId ? -1 : 1));
}

/** What a listing asks the personality registry: whether an id is known. */
type PersonalityLookup = Pick<FilePersonalityRegistry, 'describe'>;

async function publicListing(
  env: SuiteRoots,
  registry: () => Promise<PersonalityLookup>,
  suiteId: string,
  dirIgnored: boolean,
): Promise<EvalSuiteListing> {
  const status = await publicSuiteStatus(env, suiteId);
  const pub = { ...status };
  const empty = {
    suiteId,
    source: 'public' as const,
    personality: null,
    version: null,
    tasks: { train: 0, heldout: 0 },
    personalityInstalled: false,
    public: pub,
  };
  // Colliding dir: the note goes in `notes`, not `loadError`: the suite still resolves from the
  // import and runs (`resolveSuite` checks public ids first); pinned by eval-public-suites.test.ts.
  const note = dirIgnored ? PUBLIC_ID_COLLISION_NOTE : undefined;
  const notes = note === undefined ? {} : { notes: [note] };
  if (!status.imported) {
    return { ...empty, ...notes, loadError: notImportedMessage(suiteId) };
  }
  try {
    const loaded = await resolvePublicSuite(env, suiteId, 'all');
    return {
      ...empty,
      personality: loaded.manifest.personality,
      version: loaded.manifest.version,
      tasks: { train: 0, heldout: loaded.tasks.length },
      personalityInstalled: Boolean((await registry()).describe(loaded.manifest.personality)),
      ...notes,
    };
  } catch (err) {
    return { ...empty, ...notes, loadError: err instanceof Error ? err.message : String(err) };
  }
}

/** `listEvalSuitesWith` over the operator's `~/.ethos` and the source tree's built-ins. */
export async function listEvalSuites(): Promise<EvalSuiteListing[]> {
  const storage = new FsStorage();
  const builtin = await builtinSuitesDirOn(storage);
  return listEvalSuitesWith({
    storage,
    dataDir: ethosDir(),
    ...(builtin !== undefined ? { builtinSuitesDir: builtin } : {}),
  });
}
