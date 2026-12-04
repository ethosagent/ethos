// Evidence bytes for verifier-first goals (decisions D9).
//
// Single owner of evidence BYTES: the one `EvidenceStore` built in wiring. Evidence ROWS are owned by
// `SQLiteGoalStore.appendEvidence` (append-only). This class never touches the filesystem itself: the
// injected `cas` is an `FsContentStore` over the compose-time `Storage` (never a `ScopedStorage`), rooted
// at `~/.ethos/goals/evidence/`, apart from `~/.ethos/cas`, so `gcCas` cannot sweep it.
//
// Guarantees and their enforcers (project rule 12):
//   - a resolved secret value never reaches the blob ..... `scrubSecretValues` + `redactString`/`redactPii`
//       (@ethosagent/safety-redact) in `EvidenceStore.put`; pinned by evidence-store.test.ts
//       "R8 resolved secret scrubbed" and "pattern-redacted sk-ant key".
//   - a residual detection is operator-only ............... `put` sets `redacted` from `detectSecrets`;
//       `read` refuses `{ operator: false }` for such a row; pinned by "residual secret marks redacted
//       and non-operator read refused". Limitation: `read` is the only gate; a caller that reads the CAS
//       directly bypasses it.
//   - blobs are capped ................................... `capText` (1 MiB) and the per-goal check in `put`;
//       pinned by "cap truncates" and "goal cap stubs".
//   - tampered bytes are never served .................... `read` re-hashes via `cas.hash`; pinned by
//       "read detects hash mismatch".
//   - prune never removes a lock payload, a baseline or a still-referenced blob ... `prune`; pinned by
//       "prune keeps lock payload and shared blobs" and "keeps a blob a goal outside goalIds still
//       references". Limitation: a reference is only visible for goals in `goalIds` or in
//       `deps.liveGoalIds()`; wiring must supply `liveGoalIds` listing every goal, or a hash shared with an
//       unlisted goal can be deleted.
import { detectSecrets, redactPii, redactString } from '@ethosagent/safety-redact';
import type {
  ContentStore,
  EvidenceKind,
  EvidenceRow,
  GoalVerificationStore,
} from '@ethosagent/types';

export const EVIDENCE_BLOB_CAP = 1024 * 1024;
export const EVIDENCE_GOAL_CAP = 32 * 1024 * 1024;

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
  /** Goals whose rows count as references when deciding if a blob is shared. Defaults to `goalIds`. */
  liveGoalIds?: () => readonly string[];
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

export type EvidenceReadResult =
  | { text: string }
  | { refused: 'redacted' | 'purged' | 'missing' | 'hash_mismatch' };

/** Kinds `prune` never touches: they are the lock's own evidence. */
const KEEP_KINDS: ReadonlySet<EvidenceKind> = new Set(['lock_payload', 'baseline']);

const TRUNCATION_MARKER = `\n[truncated: evidence exceeds ${EVIDENCE_BLOB_CAP} bytes]`;

function scrubSecretValues(text: string, secrets: ReadonlyMap<string, string>): string {
  const entries = [...secrets]
    .filter(([, v]) => v.length > 0)
    .sort((a, b) => b[1].length - a[1].length);
  let out = text;
  for (const [name, value] of entries) out = out.split(value).join(`[REDACTED:secret:${name}]`);
  return out;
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

  constructor(private readonly deps: EvidenceStoreDeps) {
    this.now = deps.now ?? Date.now;
  }

  async put(i: EvidencePutInput): Promise<EvidenceRow> {
    // 1-2. exact-value scrub (longest first), then pattern and PII redaction.
    const scrubbed = redactPii(
      redactString(scrubSecretValues(i.text, i.secretValues ?? new Map())),
    );
    // 3. anything a pattern still sees makes the blob operator-only.
    let redacted = detectSecrets(scrubbed).length > 0;
    // 4. per-blob cap.
    const capped = capText(scrubbed);
    let { text } = capped;
    let truncated = capped.truncated;
    // 5. per-goal cap: over it, store a small stub so the row (and its link) still exists.
    const used = this.liveBytes(i.goalId);
    if (used + Buffer.byteLength(text, 'utf-8') > EVIDENCE_GOAL_CAP) {
      text = `[evidence omitted: per-goal cap of ${EVIDENCE_GOAL_CAP} bytes reached]`;
      truncated = true;
      redacted = false;
    }
    // 6-7. bytes, then the row.
    const contentSha256 = await this.deps.cas.put(text);
    return this.deps.rows.appendEvidence({
      goalId: i.goalId,
      attemptN: i.attemptN,
      criterionId: i.criterionId,
      kind: i.kind,
      producer: i.producer,
      contentSha256,
      bytes: Buffer.byteLength(text, 'utf-8'),
      mime: i.mime,
      redacted,
      truncated,
    });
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
   * Purge evidence older than `olderThanMs` for `goalIds` (the caller passes terminal goals only). Rows are
   * kept and marked purged; a blob is deleted only when no non-purged row still references its hash.
   */
  async prune(i: {
    goalIds: readonly string[];
    olderThanMs: number;
  }): Promise<{ purged: number; keptShared: number }> {
    const at = this.now();
    const cutoff = at - i.olderThanMs;
    const victims: EvidenceRow[] = [];
    for (const goalId of i.goalIds) {
      for (const r of this.deps.rows.listEvidence(goalId)) {
        if (r.purgedAt === null && !KEEP_KINDS.has(r.kind) && r.createdAt <= cutoff)
          victims.push(r);
      }
    }
    const victimIds = new Set(victims.map((r) => r.id));
    const referenced = new Set<string>();
    const scan = new Set([...i.goalIds, ...(this.deps.liveGoalIds?.() ?? [])]);
    for (const goalId of scan) {
      for (const r of this.deps.rows.listEvidence(goalId)) {
        if (r.purgedAt === null && !victimIds.has(r.id)) referenced.add(r.contentSha256);
      }
    }
    let keptShared = 0;
    for (const hash of new Set(victims.map((r) => r.contentSha256))) {
      if (referenced.has(hash)) keptShared++;
      else await this.deps.cas.remove(hash);
    }
    if (victims.length > 0)
      this.deps.rows.markEvidencePurged(
        victims.map((r) => r.id),
        at,
      );
    return { purged: victims.length, keptShared };
  }

  /** Bytes the goal's live (non-purged) rows hold, each distinct blob counted once. */
  private liveBytes(goalId: string): number {
    const seen = new Map<string, number>();
    for (const r of this.deps.rows.listEvidence(goalId)) {
      if (r.purgedAt === null) seen.set(r.contentSha256, r.bytes);
    }
    let total = 0;
    for (const b of seen.values()) total += b;
    return total;
  }
}
