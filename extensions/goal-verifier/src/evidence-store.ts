// Evidence bytes for verifier-first goals (decisions D9).
//
// Single owner of evidence BYTES: the one `EvidenceStore` built in wiring. Evidence ROWS are owned by
// `SQLiteGoalStore.appendEvidence` (append-only). This class never touches the filesystem itself: the
// injected `cas` is an `FsContentStore` over the compose-time `Storage` (never a `ScopedStorage`), rooted
// at `~/.ethos/goals/evidence/`, apart from `~/.ethos/cas`, so `gcCas` cannot sweep it.
//
// Guarantees and their enforcers (project rule 12):
//   - the exact resolved secret value is replaced ......... `scrubSecretValues` (all occurrences, overlaps
//       merged, in the original text) in `EvidenceStore.put`; pinned by evidence-store.test.ts
//       "R8 resolved secret scrubbed", "scrubs the longest secret first", "overlapping secret values leave
//       no tail". Secret names are restricted by `SECRET_NAME_RE`; pinned by "refuses a secret name
//       outside the identifier shape".
//   - known token shapes are redacted ..................... `redactString`/`redactPii` (safety-redact);
//       pinned by "pattern-redacted sk-ant key".
//   - a residual detection is operator-only ............... `put` sets `redacted` from `detectSecrets`;
//       `read` refuses `{ operator: false }` for such a row; pinned by "residual secret marks redacted
//       and non-operator read refused".
//   - blobs are capped ................................... `capText` (1 MiB) and the per-goal check in `put`
//       (in-flight reservation `reserved`); pinned by "cap truncates", "goal cap stubs" and "parallel puts
//       at the goal cap never exceed it".
//   - tampered bytes are never served .................... `read` re-hashes via `cas.hash`; pinned by
//       "read detects hash mismatch".
//   - prune never removes a lock payload, a baseline or a still-referenced blob ... `prune` reads
//       `allGoalIds()`; pinned by "prune keeps lock payload and shared blobs", "shared empty-stdout blob
//       outside the terminal set survives and stays readable", "never deletes a hash referenced only by a baseline
//       row" and the boundary test "pins the boundary".
//   - a locked file is stored as the raw bytes the lock hashed ... `putLockedFile` (no scrub, redact or truncate;
//       refuses a hash mismatch, a file over EVIDENCE_BLOB_CAP and a full baseline cap (`baselineCapBytes`, outside
//       EVIDENCE_GOAL_CAP); the row is `redacted: true`
//       so a non-operator read is refused); pinned by "P12 stores the raw bytes unredacted...", "refuses bytes
//       that do not hash to the lock sha", "refuses a file over the blob cap", "refuses, never stubs...",
//       "P23 a large baseline does not consume the goal budget". This
//       is the ONE exception to the redaction guarantees above: a locked file is a fixture the lock hashes, and
//       redacting it would make staging report a false `lock_violation` on every goal.
//   - base64 payloads are refused ......................... `put` (mime containing ';base64') until plan item
//       #8 (screenshots) lands; pinned by "refuses base64 mime until screenshots land".
//
// Limitations (no enforcer; do not read the guarantees above as stronger):
//   - Raw locked files can contain fixture secrets; they land unredacted in ~/.ethos/goals/evidence, which is
//     inside the state backup scope. Reads are operator-only, but the bytes at rest are not scrubbed.
//   - Only the literal resolved value is scrubbed. An encoded form (URL-encoded, base64) or a decoded DSN
//     whose password contains '@' is not matched by the exact-value pass.
//   - Pattern redaction is regex-limited. Keys glued to a preceding token character (`xAKIA...`, or JSON
//     `\nAKIA...`) and adjacent keys (`AKIA...AKIA...`) are neither redacted nor detected: the left-boundary
//     lookbehind lives in @ethosagent/safety-redact (carried to the final review).
//   - `detectSecrets` uses the same regexes as `redactString`, so `redacted = true` is not an independent
//     check: it only fires when one pattern's replacement unlocks another.
//   - In-process, `prune` takes an exclusive gate and waits for in-flight `put`s (`enterPut`/`exitPut`);
//     pinned by "prune excludes in-flight puts". This class has no cross-process gate: the composition root
//     wraps it in `LockedEvidenceStore` (packages/wiring/src/goal-evidence-lock.ts), one sentinel lock global
//     to the evidence root around every `put` and `prune`; pinned by goal-evidence-lock.test.ts, "two stores
//     on one root exclude each other: a prune in B does not start inside a put in A".
//   - `putLockedFile` stores UTF-8 text (the sandbox's `readFiles` returns strings), so a non-UTF-8 fixture does
//     not round-trip byte-exact: the lock hashes the decoded text, not the file's bytes (carried to D3/D4).
//   - D3 obligation: every locked file's bytes must be referenced by a `baseline` evidence row (KEEP_KINDS)
//     so `prune` can never delete them; prune only guards bytes that some non-purged row names.
import { detectSecrets, redactPii, redactString } from '@ethosagent/safety-redact';
import type {
  ContentStore,
  EvidenceKind,
  EvidenceRow,
  GoalVerificationStore,
} from '@ethosagent/types';

export const EVIDENCE_BLOB_CAP = 1024 * 1024;
export const EVIDENCE_GOAL_CAP = 32 * 1024 * 1024;
/** Default ceiling for a goal's `baseline` rows (the workspace listing, the package scripts, locked files). */
export const EVIDENCE_BASELINE_CAP = 256 * 1024 * 1024;
/** `criterionId` of the `baseline` row holding the pre-work workspace listing (baseline.ts `captureBaseline`). */
export const WORKSPACE_BASELINE = 'workspace_manifest';
/** `criterionId` of the `baseline` row holding every package.json's parsed manifest, minus the metadata allowlist, at baseline time (P22, P27). */
export const PACKAGE_MANIFESTS_BASELINE = 'package_manifests';
/** `criterionId` of the `baseline` row holding how each `provenByBaseline` check ended on the pre-change workspace (baseline.ts `captureBaseline`). */
export const CHECKS_BASELINE = 'checks_baseline';

/** `ContentStore` is frozen at four methods; deletion is the concrete `FsContentStore.remove` (cas-fs). */
export type EvidenceBlobStore = ContentStore & { remove(hash: string): Promise<void> };

type EvidenceRows = Pick<
  GoalVerificationStore,
  'appendEvidence' | 'listEvidence' | 'markEvidencePurged'
>;

export interface EvidenceStoreDeps {
  cas: EvidenceBlobStore;
  rows: EvidenceRows;
  now?: () => number;
  /** EVERY goal that has evidence, terminal included: the reference set `prune` checks blobs against. */
  allGoalIds: () => readonly string[] | Promise<readonly string[]>;
  /** The finished goals (`terminalGoals`); `prune` reads it once it holds its exclusive slot, never before. */
  terminalGoalIds: () => readonly string[] | Promise<readonly string[]>;
  /** Ceiling for one goal's `baseline` rows; they never count against EVIDENCE_GOAL_CAP. Default EVIDENCE_BASELINE_CAP. */
  baselineCapBytes?: number;
}

export interface EvidencePutInput {
  goalId: string;
  attemptN: number | null;
  criterionId: string | null;
  kind: EvidenceKind;
  producer: EvidenceRow['producer'];
  mime: string;
  text: string;
  secretValues?: ReadonlyMap<string, string>;
}

/** What `prune` did (or, with `dryRun`, would do): rows marked, blobs kept for another live row, blobs deleted. */
export interface EvidencePruneResult {
  /** Terminal goals considered (read inside the lock). */
  goals: number;
  purged: number;
  keptShared: number;
  blobsRemoved: number;
  bytesFreed: number;
}

export type EvidenceReadResult =
  | { text: string }
  | { refused: 'redacted' | 'purged' | 'missing' | 'hash_mismatch' };

/** Kinds `prune` never touches: they are the lock's own evidence. */
const KEEP_KINDS: ReadonlySet<EvidenceKind> = new Set(['lock_payload', 'baseline']);

const TRUNCATION_MARKER = `\n[truncated: evidence exceeds ${EVIDENCE_BLOB_CAP} bytes]`;

const SECRET_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;

export class EvidenceStoreError extends Error {
  constructor(
    readonly code:
      | 'bad_secret_name'
      | 'base64_unsupported'
      | 'locked_file_hash_mismatch'
      | 'locked_file_too_large'
      | 'goal_cap_reached',
    detail: string,
  ) {
    super(`${code}: ${detail}`);
    this.name = 'EvidenceStoreError';
  }
}

/** Every occurrence of every secret in the ORIGINAL text, overlaps merged, replaced once. */
function scrubSecretValues(text: string, secrets: ReadonlyMap<string, string>): string {
  const spans: Array<{ start: number; end: number; names: string[] }> = [];
  for (const [name, value] of secrets) {
    if (!SECRET_NAME_RE.test(name)) throw new EvidenceStoreError('bad_secret_name', name);
    if (value.length === 0) continue;
    for (let at = text.indexOf(value); at !== -1; at = text.indexOf(value, at + 1)) {
      spans.push({ start: at, end: at + value.length, names: [name] });
    }
  }
  spans.sort((a, b) => a.start - b.start || b.end - a.end);
  let out = '';
  let pos = 0;
  let cur: { start: number; end: number; names: string[] } | null = null;
  const flush = () => {
    if (!cur) return;
    out += `${text.slice(pos, cur.start)}[REDACTED:secret:${cur.names.join('+')}]`;
    pos = cur.end;
  };
  for (const s of spans) {
    if (cur && s.start < cur.end) {
      // A span fully inside the current one adds no bytes, so its name adds nothing either.
      if (s.end > cur.end) {
        cur.end = s.end;
        for (const n of s.names) if (!cur.names.includes(n)) cur.names.push(n);
      }
    } else {
      flush();
      cur = { ...s, names: [...s.names] };
    }
  }
  flush();
  return out + text.slice(pos);
}

function capText(text: string): { text: string; truncated: boolean } {
  if (Buffer.byteLength(text, 'utf-8') <= EVIDENCE_BLOB_CAP) return { text, truncated: false };
  const room = EVIDENCE_BLOB_CAP - Buffer.byteLength(TRUNCATION_MARKER, 'utf-8');
  // A cut inside a multi-byte sequence decodes to U+FFFD; drop it so the head is valid text.
  const head = Buffer.from(text, 'utf-8').subarray(0, room).toString('utf-8').replace(/�+$/, '');
  return { text: head + TRUNCATION_MARKER, truncated: true };
}

export class EvidenceStore {
  private readonly now: () => number;
  /** Bytes of puts in flight per goal; taken before the first await, released in `finally`. */
  private readonly reserved = new Map<string, number>();
  /** The same, for `putLockedFile` (kind `baseline`), which has its own ceiling. */
  private readonly reservedBaseline = new Map<string, number>();
  // Reader/writer gate: puts share, prune is exclusive (see the header: "prune excludes in-flight puts").
  private putsInFlight = 0;
  private pruning = false;
  private readonly gateWaiters: Array<() => void> = [];
  private drainWaiter: (() => void) | null = null;
  private pruneTail: Promise<void> = Promise.resolve();

  constructor(private readonly deps: EvidenceStoreDeps) {
    this.now = deps.now ?? Date.now;
  }

  /**
   * Steps 1-2 of `put` for text that is not stored as a blob (a verdict's detail string): exact resolved
   * values first, then token-shape and PII redaction. Pinned by verifier-d3-round3.test.ts "detail strings are redacted".
   */
  redactText(text: string, secretValues?: ReadonlyMap<string, string>): string {
    return redactPii(redactString(scrubSecretValues(text, secretValues ?? new Map())));
  }

  async put(i: EvidencePutInput): Promise<EvidenceRow> {
    if (i.mime.includes(';base64')) {
      throw new EvidenceStoreError('base64_unsupported', 'binary evidence waits for plan item #8');
    }
    // 1-2. exact-value scrub, then pattern and PII redaction.
    const scrubbed = this.redactText(i.text, i.secretValues);
    // 3. anything a pattern still sees makes the blob operator-only.
    let redacted = detectSecrets(scrubbed).length > 0;
    // 4. per-blob cap.
    const capped = capText(scrubbed);
    let { text } = capped;
    let truncated = capped.truncated;
    // The shared slot is held until the row is appended: `prune` waits for it, so it cannot delete a blob
    // a put has just decided to reuse.
    await this.enterPut();
    try {
      // 5. per-goal cap, checked and reserved with no await in between, so parallel puts cannot all pass.
      let size = Buffer.byteLength(text, 'utf-8');
      if (
        this.liveBytes(i.goalId) + (this.reserved.get(i.goalId) ?? 0) + size >
        EVIDENCE_GOAL_CAP
      ) {
        text = `[evidence omitted: per-goal cap of ${EVIDENCE_GOAL_CAP} bytes reached]`;
        truncated = true;
        redacted = false;
        size = Buffer.byteLength(text, 'utf-8');
      }
      this.reserved.set(i.goalId, (this.reserved.get(i.goalId) ?? 0) + size);
      try {
        // 6-7. bytes, then the row.
        const contentSha256 = await this.deps.cas.put(text);
        return this.deps.rows.appendEvidence({
          goalId: i.goalId,
          attemptN: i.attemptN,
          criterionId: i.criterionId,
          kind: i.kind,
          producer: i.producer,
          contentSha256,
          bytes: size,
          mime: i.mime,
          redacted,
          truncated,
        });
      } finally {
        const left = (this.reserved.get(i.goalId) ?? 0) - size;
        if (left > 0) this.reserved.set(i.goalId, left);
        else this.reserved.delete(i.goalId);
      }
    } finally {
      this.exitPut();
    }
  }

  /**
   * Store one locked file's raw bytes as a `baseline` row (the lock's own evidence; `prune` never touches it).
   * Unlike `put` nothing is scrubbed, redacted or truncated: the lock hashed these exact bytes. It takes the
   * same in-process gate and goal-cap reservation as `put`, and refuses (never stubs) at the caps.
   */
  async putLockedFile(i: {
    goalId: string;
    path: string;
    text: string;
    sha256: string;
    /** Tags the row (the workspace baseline uses `WORKSPACE_BASELINE`); locked files leave it null. */
    criterionId?: string;
    /** Per-blob ceiling; default EVIDENCE_BLOB_CAP. The workspace baseline listing may be larger. */
    maxBytes?: number;
  }): Promise<EvidenceRow> {
    const size = Buffer.byteLength(i.text, 'utf-8');
    const cap = i.maxBytes ?? EVIDENCE_BLOB_CAP;
    if (size > cap) {
      throw new EvidenceStoreError(
        'locked_file_too_large',
        `${i.path} is ${size} bytes, over the ${cap} byte cap`,
      );
    }
    if (this.deps.cas.hash(i.text) !== i.sha256) {
      throw new EvidenceStoreError('locked_file_hash_mismatch', `${i.path} differs from the lock`);
    }
    await this.enterPut();
    try {
      const cap = this.deps.baselineCapBytes ?? EVIDENCE_BASELINE_CAP;
      if (
        this.liveBytes(i.goalId, true) + (this.reservedBaseline.get(i.goalId) ?? 0) + size >
        cap
      ) {
        throw new EvidenceStoreError('goal_cap_reached', `no room for ${i.path}`);
      }
      this.reservedBaseline.set(i.goalId, (this.reservedBaseline.get(i.goalId) ?? 0) + size);
      try {
        const contentSha256 = await this.deps.cas.put(i.text);
        if (contentSha256 !== i.sha256) {
          throw new EvidenceStoreError(
            'locked_file_hash_mismatch',
            `${i.path} stored under another hash`,
          );
        }
        return this.deps.rows.appendEvidence({
          goalId: i.goalId,
          attemptN: null,
          criterionId: i.criterionId ?? null,
          kind: 'baseline',
          producer: 'runner',
          contentSha256,
          bytes: size,
          mime: 'text/plain',
          redacted: true,
          truncated: false,
        });
      } finally {
        const left = (this.reservedBaseline.get(i.goalId) ?? 0) - size;
        if (left > 0) this.reservedBaseline.set(i.goalId, left);
        else this.reservedBaseline.delete(i.goalId);
      }
    } finally {
      this.exitPut();
    }
  }

  private async enterPut(): Promise<void> {
    while (this.pruning) await new Promise<void>((r) => this.gateWaiters.push(r));
    this.putsInFlight++;
  }

  private exitPut(): void {
    this.putsInFlight--;
    if (this.putsInFlight === 0) this.drainWaiter?.();
  }

  async read(row: EvidenceRow, opts: { operator: boolean }): Promise<EvidenceReadResult> {
    if (row.purgedAt !== null) return { refused: 'purged' };
    if (row.redacted && !opts.operator) return { refused: 'redacted' };
    const text = await this.deps.cas.get(row.contentSha256);
    if (text === null) return { refused: 'missing' };
    if (this.deps.cas.hash(text) !== row.contentSha256) return { refused: 'hash_mismatch' };
    return { text };
  }

  /**
   * Purge evidence older than `olderThanMs` for the terminal goals, which `prune` selects itself
   * (`terminalGoalIds`) once it holds its exclusive slot (through `LockedEvidenceStore`, the cross-process
   * lock too), so a goal resumed or finished while it waited is judged on its status at that moment; pinned
   * by "prune picks the terminal goals after it gets the lock" (wiring goal-evidence-lock.test.ts) and
   * "a goal that is not terminal when prune runs keeps its evidence" (evidence-prune.test.ts). Rows are
   * kept and marked purged; a blob is deleted only when no non-purged row still references its hash.
   * A terminal id absent from `allGoalIds()` is skipped (fail-safe). Rows are marked purged before bytes
   * are removed; a remove failure is thrown after all rows are marked (orphan bytes only).
   */
  async prune(i: {
    olderThanMs: number;
    /** Count only: no row is marked, no blob removed (the same counts a real run then returns). */
    dryRun?: boolean;
  }): Promise<EvidencePruneResult> {
    // Exclusive slot: queue behind earlier prunes, block new puts, wait for in-flight puts to drain.
    const prev = this.pruneTail;
    let release = () => {};
    this.pruneTail = new Promise<void>((r) => {
      release = r;
    });
    await prev;
    this.pruning = true;
    try {
      if (this.putsInFlight > 0) await new Promise<void>((r) => (this.drainWaiter = r));
      this.drainWaiter = null;
      const at = this.now();
      const cutoff = at - i.olderThanMs;
      const target = new Set(await this.deps.terminalGoalIds());
      const victims: EvidenceRow[] = [];
      const live: EvidenceRow[] = [];
      for (const goalId of await this.deps.allGoalIds()) {
        for (const r of this.deps.rows.listEvidence(goalId)) {
          if (r.purgedAt !== null) continue;
          if (target.has(goalId) && !KEEP_KINDS.has(r.kind) && r.createdAt <= cutoff)
            victims.push(r);
          else live.push(r);
        }
      }
      // Referenced = every non-purged row of every goal that is not itself about to be purged.
      const referenced = new Set(live.map((r) => r.contentSha256));
      // Rows first: a failed remove then leaves orphan bytes, never a live row without bytes.
      if (victims.length > 0 && !i.dryRun) {
        this.deps.rows.markEvidencePurged(
          victims.map((r) => r.id),
          at,
        );
      }
      let keptShared = 0;
      let blobsRemoved = 0;
      let bytesFreed = 0;
      let removeError: unknown = null;
      const sizeOf = new Map(victims.map((r) => [r.contentSha256, r.bytes]));
      for (const hash of new Set(victims.map((r) => r.contentSha256))) {
        if (referenced.has(hash)) {
          keptShared++;
          continue;
        }
        if (!i.dryRun) {
          try {
            await this.deps.cas.remove(hash);
          } catch (err) {
            removeError ??= err;
            continue;
          }
        }
        blobsRemoved++;
        bytesFreed += sizeOf.get(hash) ?? 0;
      }
      if (removeError !== null) throw removeError;

      return { goals: target.size, purged: victims.length, keptShared, blobsRemoved, bytesFreed };
    } finally {
      this.pruning = false;
      for (const w of this.gateWaiters.splice(0)) w();
      release();
    }
  }

  /**
   * Bytes the goal's live (non-purged) rows hold, each distinct blob counted once. `baseline` rows count
   * on their own ceiling (`baselineCapBytes`), so a large workspace listing never turns later evidence
   * into stubs: `baseline` selects them, otherwise they are excluded.
   */
  private liveBytes(goalId: string, baseline = false): number {
    const seen = new Map<string, number>();
    for (const r of this.deps.rows.listEvidence(goalId)) {
      if (r.purgedAt === null && (r.kind === 'baseline') === baseline) {
        seen.set(r.contentSha256, r.bytes);
      }
    }
    let total = 0;
    for (const b of seen.values()) total += b;
    return total;
  }
}
