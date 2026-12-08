// How package.json manifests are tied to the runner's own listings (decisions P22, P26, P27).
//
// Guarantees and their enforcers (rule 12):
//   - a symlinked package.json is followed only to a regular file the BASELINE listing records ......
//       `packageSources` sets `links[path] = null` for a chain, a directory-symlinked intermediate, a
//       dangling or directory target, or a `..` after a directory component (`dotDotAfterDir`); the null makes `packageReasons` (package-binding.ts) flag on every attempt.
//       Pinned by verifier-approval.test.ts "PS1", "PS2", "Q1" and "a dangling link and a link to a directory ...".
//   - a package.json text that decides a verdict is the text the after-manifest listing recorded ......
//       `unboundReads` compares sha256(content) with that path's listing digest (the digest is `sha256sum -z`
//       run in the runner's utility container, docker-sandbox.ts `parseUtilityListing`); a mismatch, an unlisted path or a
//       missing file the listing still holds makes `verifyLocked` demote passes to unverifiable. Pinned by
//       verifier-approval.test.ts "PT1", "PT2", "Q6" (a read through a link) and "a re-read whose path the after-manifest does not list ...".
//
// Limitation (no enforcer): a process that outlives the checks can still change a file after the
// after-manifest AND before the diff, then restore it before the read. Only a read whose content differs
// from the after-manifest digest is caught, so a swap that is undone before `readFiles` is not seen.
import { sha256Hex } from './canonical';
import { type ManifestEntry, parseListing } from './manifest-listing';
import type { CheckSandbox } from './sandbox';
import {
  type InfraReason,
  isPackageJsonPath,
  type PackageSnapshot,
  packageManifestChanges,
  resolveLinkTarget,
} from './test-infra';

export interface PackageSources {
  /** package.json path -> the path its manifest is read from (itself, or a symlink's resolved target). */
  sources: Map<string, string>;
  links: Record<string, string | null>;
}

/**
 * True when a `..` follows a real directory component (`sub/../a.json`). The kernel resolves such a `..` AFTER
 * following `sub`, so if the worker turns `sub` into a symlink the target moves; `resolveLinkTarget` normalises it
 * textually and cannot tell. A leading `../` is safe (its intermediates are ancestors of the link; moving one
 * changes the link's own path, which is flagged).
 */
function dotDotAfterDir(target: string): boolean {
  let seenDir = false;
  for (const seg of target.replace(/\\/g, '/').split('/')) {
    if (seg === '' || seg === '.') continue;
    if (seg === '..') {
      if (seenDir) return true;
    } else seenDir = true;
  }
  return false;
}

export function packageSources(entries: readonly ManifestEntry[]): PackageSources {
  const regular = new Set(entries.filter((e) => e.type === 'f').map((e) => e.path));
  const sources = new Map<string, string>();
  const links: Record<string, string | null> = {};
  for (const e of entries) {
    if (!isPackageJsonPath(e.path)) continue;
    if (e.type === 'f') {
      sources.set(e.path, e.path);
    } else if (e.type === 'l') {
      const target = dotDotAfterDir(e.digest) ? null : resolveLinkTarget(e.path, e.digest);
      links[e.path] = target !== null && regular.has(target) ? target : null;
      if (links[e.path] !== null) sources.set(e.path, target as string);
    }
  }
  return { sources, links };
}

/** One re-read: the path it was read from and its text, or null when the sandbox reported it missing. */
export interface PackageRead {
  from: string;
  content: string | null;
}

/**
 * Names of the reads that do not match `afterListing`. A text must equal the listed regular file's
 * digest; a missing file must be absent from the listing. No listing means nothing is bound.
 */
export function unboundReads(
  afterListing: string | null,
  reads: ReadonlyMap<string, PackageRead>,
): string[] {
  const listed =
    afterListing === null
      ? null
      : new Map((afterListing === '' ? [] : parseListing(afterListing)).map((e) => [e.path, e]));
  const out: string[] = [];
  for (const [name, r] of reads) {
    const e = listed?.get(r.from);
    const ok =
      listed !== null &&
      (r.content === null ? e === undefined : e?.type === 'f' && e.digest === sha256Hex(r.content));
    if (!ok) out.push(name);
  }
  return out;
}

/**
 * P22, P27: each package.json whose listing entry changed (added, edited or deleted: the content-hash
 * listing of P20 proves every other one byte-identical to the baseline) is re-read and its parsed
 * manifest, minus the metadata allowlist, compared with the baseline copy. The diff text is never
 * consulted. A missing baseline copy or an unreadable file fails closed. Every text read is bound to
 * the after-manifest listing (`unboundReads`); `unbound` names the reads that do not match it.
 * Pinned by verifier-package-json.test.ts E1-E4, "P27 ...", "I-A ..." and "a baseline with no manifests copy", and verifier-approval.test.ts "PT1".
 */
export async function packageReasons(i: {
  changedPaths: readonly string[];
  snapshot: PackageSnapshot | null;
  afterListing: string | null;
  read: (paths: readonly string[]) => ReturnType<CheckSandbox['readFiles']>;
}): Promise<{ reasons: InfraReason[]; unbound: string[] }> {
  const { snapshot } = i;
  // A manifest nobody can compare is class `runner`: it may hide a changed script (fail closed to a review).
  if (snapshot === null) {
    return {
      reasons: [{ class: 'runner', text: 'package.json manifests baseline is missing' }],
      unbound: [],
    };
  }
  const paths = [...new Set(i.changedPaths.filter(isPackageJsonPath))];
  const reasons: InfraReason[] = [];
  // Symlinked package.json: an edit of the target changes the manifest the link stands for.
  const changedKeys = new Set(
    i.changedPaths.map((p) => resolveLinkTarget('package.json', p)?.toLowerCase()),
  );
  const viaLink = new Map<string, string>();
  for (const [link, target] of Object.entries(snapshot.links ?? {})) {
    if (target === null) {
      reasons.push({
        class: 'runner',
        text: `package.json symlink target cannot be followed: ${link}`,
      });
    } else if (!paths.includes(link) && changedKeys.has(target.toLowerCase())) {
      viaLink.set(link, target);
    }
  }
  const toRead = [...new Set([...paths, ...viaLink.values()])];
  const current = new Map<string, string | null>();
  const reads = new Map<string, PackageRead>();
  if (toRead.length > 0) {
    const byPath = new Map((await i.read(toRead)).map((x) => [x.path, x]));
    const note = (name: string, from: string) => {
      const f = byPath.get(from);
      if (f !== undefined && 'content' in f) {
        current.set(name, f.content);
        reads.set(name, { from, content: f.content });
      } else if (f !== undefined && f.error === 'missing') {
        current.set(name, null);
        reads.set(name, { from, content: null });
      } else reasons.push({ class: 'runner', text: `package.json could not be read: ${name}` });
    };
    for (const p of paths) note(p, p);
    for (const [link, target] of viaLink) note(link, target);
  }
  return {
    reasons: [...reasons, ...packageManifestChanges({ baseline: snapshot, current })],
    unbound: unboundReads(i.afterListing, reads),
  };
}
