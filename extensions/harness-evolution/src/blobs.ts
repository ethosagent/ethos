// Variant blob access (plan 05 D1, File Structure `blobs.ts`): the ONLY writer of variant bytes.
// Single owners: `VariantBlobs` writes; `collectBlobs` (packages/wiring/src/harness-gc.ts) is the only deleter.
//
// Enforcers, by guarantee (rule 12):
//   - blob bytes have one owner ......... `VariantBlobs.put` is the sole `ContentStore.put` caller in
//       this package; the instance is `FsContentStore` at `learning/evolution/blobs` (wired in
//       packages/wiring/src/evolution.ts). Pinned by `__tests__/no-live-writes.test.ts`.
//   - this module writes no personality file ... it holds a `ContentStore`, not a `Storage`;
//       `materialize` returns bytes for an overlay, it writes nothing.
//   - every manifest key is an allowed path ... `assertVariantPath` on each key (`__tests__/blobs.test.ts`).

import { type ContentStore, EthosError } from '@ethosagent/types';
import { assertVariantPath } from './surface';
import type { MaterializedVariant, VariantManifest, VariantRelPath } from './types';

type FileContents = Readonly<Record<string, string | null | undefined>>;
type ManifestFiles = VariantManifest['files'];

export class VariantBlobs {
  constructor(private readonly store: ContentStore) {}

  /** relPath → blob hash (or null). Pure: nothing is written. */
  hashesOf(files: FileContents): ManifestFiles {
    const out: Record<string, string | null> = {};
    for (const [rel, text] of Object.entries(files)) {
      assertVariantPath(rel);
      out[rel] = typeof text === 'string' ? this.store.hash(text) : null;
    }
    return out as ManifestFiles;
  }

  /** Store every non-null file; returns the manifest's file map. Unchanged files dedupe. */
  async put(files: FileContents): Promise<ManifestFiles> {
    const hashes = this.hashesOf(files);
    // Distinct texts only: two writers for one hash would race on the same blob path.
    const texts = new Set(Object.values(files).filter((t): t is string => typeof t === 'string'));
    await Promise.all([...texts].map((text) => this.store.put(text)));
    return hashes;
  }

  /** Read a manifest back into file contents. A missing blob is an error, never an empty file. */
  async load(files: ManifestFiles): Promise<Record<string, string | null>> {
    const entries = await Promise.all(
      (Object.entries(files) as Array<[VariantRelPath, string | null | undefined]>).map(
        async ([rel, hash]): Promise<[string, string | null]> => {
          if (hash === null || hash === undefined) return [rel, null];
          const text = await this.store.get(hash);
          if (text === null) {
            throw new EthosError({
              code: 'FILE_NOT_FOUND',
              cause: `variant blob ${hash} (${rel}) is missing from the store.`,
              action:
                'A variant refused for a secret or injection pattern is never stored; pick another variant (`ethos harness tree <personality>`).',
            });
          }
          return [rel, text];
        },
      ),
    );
    return Object.fromEntries(entries);
  }

  /** The overlay shadow list for one variant: absolute path → bytes, null = hidden (D7). */
  async materialize(input: {
    variantId: string;
    personalityId: string;
    personalityDir: string;
    files: FileContents;
  }): Promise<MaterializedVariant> {
    const dir = input.personalityDir.replace(/\/+$/, '');
    const shadows = Object.entries(input.files).map(([rel, text]) => {
      assertVariantPath(rel);
      return { path: `${dir}/${rel}`, content: typeof text === 'string' ? text : null };
    });
    return {
      variantId: input.variantId,
      personalityId: input.personalityId,
      personalityDir: dir,
      shadows,
    };
  }
}
