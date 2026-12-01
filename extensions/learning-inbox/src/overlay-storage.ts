// The isolation layer a replay run reads through (plan `trust-before-reach.md`
// Part 4, L-T3, Design section 3).
//
// A replay answers one question — "does this candidate do better than what is
// live?" — by running frozen cases against a loop that sees a few paths
// differently. `OverlayStorage` is that difference, and nothing more:
//
//   - a skill candidate shadows its `destination`, so the skills scanner reads
//     the candidate's bytes where the live file's would be (and SEES the file
//     at all when the candidate is a create — `listEntries` synthesizes the
//     entry, which is what `UniversalScanner.discoverFiles` walks);
//   - an Expression candidate shadows `soulFile` with
//     `serializeLivingSoul({ core, expression: candidate, learningLog })`, so
//     Core and the learning log are byte-identical to what is on disk and only
//     the Expression region differs. The bytes are computed by the CALLER
//     (`shadowForCandidate` in `packages/wiring/src/learning-replay.ts`) —
//     `serializeLivingSoul` lives in `@ethosagent/personalities`, and this
//     package deliberately depends on `@ethosagent/types` alone.
//
// Every write, append, remove, rename, mkdir and chmod through the overlay
// throws `BoundaryError`. A replay is a MEASUREMENT, not a run: nothing it does
// may reach disk, and a refusal that is loud is better than a write that is
// quiet. The baseline arm takes an overlay too, with no shadow — it measures
// what is already live, and it must not write either.
//
// WHAT THIS DOES NOT COVER, honestly (rule 12 — name the enforcer or record the
// limitation):
//
//   - Raw-SQLite stores do not go through `Storage` at all, so the overlay
//     cannot stop them: `outbox.db`, `jobs.db`, `sessions.db`, the delivery
//     ledger, the notify queue and every other store in CLAUDE.md's "Allowed
//     exceptions" list open a path directly through `@ethosagent/sqlite`.
//   - What actually keeps a replay from publishing is `RunOptions.dryRun`
//     (X-D6): `DefaultToolRegistry.executeParallel`
//     (`packages/core/src/tool-registry.ts`) returns `synthesizeDryRunResult`
//     WITHOUT calling `tool.execute`, so a tool never runs at all. The outbox
//     gate that would queue a `send_message` lives inside `executeSendMessage`
//     (`extensions/tools-messaging/src/index.ts`, O-D3) — inside the `execute`
//     that never runs — so a gated `send_message` in a dry-run plan creates no
//     outbox row. Both enforcers are pinned by
//     `packages/wiring/src/__tests__/replay-isolation.test.ts`.
//   - The overlay compares paths lexically (`node:path.resolve`), not by inode.
//     It follows the same symlinks the base storage does; a symlinked
//     `destination` is shadowed under the name it was given, not under its
//     target. `ScopedStorage` is the layer that polices symbolic containment.
//   - It synthesizes the shadowed FILE, never its ancestors. A `destination`
//     whose parent directory does not exist on disk is not made to appear,
//     because `mkdir` is refused like every other write.
//   - Paths are compared case-sensitively: on a case-insensitive filesystem (macOS default) a
//     hidden `skills/Foo.md` does NOT hide an on-disk `foo.md`. Hidden files
//     (`content: null`, plan 05 D7): ancestors are never synthesized or hidden,
//     and a hidden DIRECTORY name is not supported — only files.

import { basename, dirname, resolve } from 'node:path';
import {
  BoundaryError,
  type Storage,
  type StorageDirEntry,
  type StorageRemoveOptions,
  type StorageWriteOptions,
} from '@ethosagent/types';

/** One path a replay or variant arm sees differently, and the bytes it sees there. */
export interface OverlayShadow {
  /** Absolute path — a skill candidate's `destination`, a personality's `soulFile`, a variant file. */
  path: string;
  /**
   * What `read` returns at `path`, whatever is (or is not) on disk. `null` HIDES the path: it
   * reads as absent and is dropped from listings (a variant that deletes a file, plan 05 D7).
   */
  content: string | null;
}

const WHY = 'replay overlay is read-only — a replay measures a candidate, it never writes';

interface ShadowEntry {
  name: string;
  /** null = hidden. */
  content: string | null;
  bytes: Uint8Array | null;
}

export class OverlayStorage implements Storage {
  private readonly base: Storage;
  /** `resolve()`d path → entry; every comparison is against this. Last shadow for a path wins. */
  private readonly byPath = new Map<string, ShadowEntry>();
  /** `resolve()`d directory → names of shadow entries directly inside it. */
  private readonly byDir = new Map<string, string[]>();
  /**
   * One fixed mtime for every shadowed path, taken at construction. Consumers
   * cache parsed content by mtime (`UniversalScanner.loadSkill`,
   * `FilePersonalityRegistry.loadFromDirectory`), so a stable value means one
   * parse per replay instead of one per read — and the shadow never changes
   * during a run.
   */
  private readonly shadowMtimeMs: number;

  constructor(
    base: Storage,
    shadow: OverlayShadow | readonly OverlayShadow[] | null,
    opts?: { now?: () => number },
  ) {
    this.base = base;
    const list: readonly OverlayShadow[] =
      shadow === null ? [] : Array.isArray(shadow) ? shadow : [shadow as OverlayShadow];
    const encoder = new TextEncoder();
    for (const s of list) {
      const path = resolve(s.path);
      this.byPath.set(path, {
        name: basename(path),
        content: s.content,
        bytes: s.content === null ? null : encoder.encode(s.content),
      });
    }
    for (const path of this.byPath.keys()) {
      const dir = dirname(path);
      this.byDir.set(dir, [...(this.byDir.get(dir) ?? []), basename(path)]);
    }
    this.shadowMtimeMs = (opts?.now ?? Date.now)();
  }

  private entryAt(path: string): ShadowEntry | undefined {
    return this.byPath.get(resolve(path));
  }

  // --- Reads ----------------------------------------------------------

  async read(path: string): Promise<string | null> {
    const e = this.entryAt(path);
    return e ? e.content : this.base.read(path);
  }

  async readBytes(path: string): Promise<Uint8Array | null> {
    const e = this.entryAt(path);
    return e ? e.bytes : this.base.readBytes(path);
  }

  async exists(path: string): Promise<boolean> {
    const e = this.entryAt(path);
    return e ? e.content !== null : this.base.exists(path);
  }

  async mtime(path: string): Promise<number | null> {
    const e = this.entryAt(path);
    if (!e) return this.base.mtime(path);
    return e.content === null ? null : this.shadowMtimeMs;
  }

  async list(dir: string): Promise<string[]> {
    const names = await this.base.list(dir);
    const inDir = this.byDir.get(resolve(dir));
    if (!inDir) return names;
    const out = names.filter((n) => !this.isHiddenName(dir, n));
    for (const n of inDir) {
      const e = this.byPath.get(resolve(dir, n));
      if (e && e.content !== null && !out.includes(n)) out.push(n);
    }
    return out;
  }

  async listEntries(dir: string): Promise<StorageDirEntry[]> {
    const entries = await this.base.listEntries(dir);
    const inDir = this.byDir.get(resolve(dir));
    if (!inDir) return entries;
    // A create must be VISIBLE, not just readable: the skills scanner walks
    // `listEntries` and never opens a file it did not list.
    const out = entries.filter((e) => !this.isHiddenName(dir, e.name));
    for (const name of inDir) {
      const shadow = this.byPath.get(resolve(dir, name));
      if (!shadow || shadow.content === null) continue;
      const entry: StorageDirEntry = {
        name,
        isDir: false,
        size: shadow.bytes?.byteLength ?? 0,
        mtimeMs: this.shadowMtimeMs,
      };
      const at = out.findIndex((e) => e.name === name);
      // A rewrite: the live entry's size and mtime would describe the live bytes,
      // which is not what a read at this path returns.
      if (at === -1) out.push(entry);
      else out[at] = entry;
    }
    return out;
  }

  private isHiddenName(dir: string, name: string): boolean {
    return this.byPath.get(resolve(dir, name))?.content === null;
  }

  // --- Writes: every one of them is refused ---------------------------

  async write(path: string, _content: string | Uint8Array, _opts?: StorageWriteOptions) {
    throw new BoundaryError('write', path, [], WHY);
  }

  async append(path: string, _content: string): Promise<void> {
    throw new BoundaryError('write', path, [], WHY);
  }

  async writeAtomic(path: string, _content: string | Uint8Array, _opts?: StorageWriteOptions) {
    throw new BoundaryError('write', path, [], WHY);
  }

  async mkdir(dir: string): Promise<void> {
    throw new BoundaryError('write', dir, [], WHY);
  }

  async remove(path: string, _opts?: StorageRemoveOptions): Promise<void> {
    throw new BoundaryError('write', path, [], WHY);
  }

  async rename(from: string, _to: string): Promise<void> {
    throw new BoundaryError('write', from, [], WHY);
  }

  async chmod(path: string, _mode: number): Promise<void> {
    throw new BoundaryError('write', path, [], WHY);
  }
}
