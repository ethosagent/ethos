/**
 * The workspace listing behind `manifest()` and `diff()` (decisions P20). One record per path
 * under the workspace root, `.git` included, NUL-separated fields, sorted by path:
 *
 *   path NUL type NUL mode NUL size NUL digest NUL
 *
 * type is find's %y (f d l p s c b), mode the octal permission bits, size the byte size for
 * regular files ('' otherwise), digest the sha256 of a regular file's content or the TARGET
 * STRING of a symlink (never followed), '' otherwise. No mtime, no git index, no git ls-files:
 * changedPaths cannot be hidden by anything the worker does to `.git`, timestamps or ignore
 * files. Pinned by manifest-listing.test.ts and the P20 cases in docker-sandbox.it.test.ts.
 */
export interface ManifestEntry {
  path: string;
  type: string;
  mode: string;
  size: string;
  digest: string;
}

const FIELDS = 5;

export function serializeListing(entries: readonly ManifestEntry[]): string {
  const sorted = [...entries].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  return sorted.map((e) => `${e.path}\0${e.type}\0${e.mode}\0${e.size}\0${e.digest}\0`).join('');
}

/** Throws on a malformed or empty listing: an unreadable baseline must never mean "no changes". */
export function parseListing(listing: string): ManifestEntry[] {
  if (listing === '') throw new Error('workspace baseline listing is empty or missing');
  if (!listing.endsWith('\0')) throw new Error('workspace baseline listing is malformed');
  const parts = listing.slice(0, -1).split('\0');
  if (parts.length % FIELDS !== 0) throw new Error('workspace baseline listing is malformed');
  const out: ManifestEntry[] = [];
  for (let i = 0; i < parts.length; i += FIELDS) {
    out.push({
      path: parts[i] ?? '',
      type: parts[i + 1] ?? '',
      mode: parts[i + 2] ?? '',
      size: parts[i + 3] ?? '',
      digest: parts[i + 4] ?? '',
    });
  }
  return out;
}

export interface ListingChange {
  kind: 'A' | 'D' | 'M';
  path: string;
}

/**
 * Added, removed, or content/type/mode/size/target changed. Throws when `baseline` is empty or
 * either side is malformed. An EMPTY `current` is a real worker state (`rm -rf *`): every baseline
 * path is then deleted.
 */
export function compareListings(baseline: string, current: string): ListingChange[] {
  const before = new Map(parseListing(baseline).map((e) => [e.path, e]));
  const after = new Map((current === '' ? [] : parseListing(current)).map((e) => [e.path, e]));
  const out: ListingChange[] = [];
  for (const [p, e] of after) {
    const old = before.get(p);
    if (old === undefined) out.push({ kind: 'A', path: p });
    else if (
      old.type !== e.type ||
      old.mode !== e.mode ||
      old.size !== e.size ||
      old.digest !== e.digest
    )
      out.push({ kind: 'M', path: p });
  }
  for (const p of before.keys()) if (!after.has(p)) out.push({ kind: 'D', path: p });
  return out.sort((x, y) => (x.path < y.path ? -1 : x.path > y.path ? 1 : 0));
}
