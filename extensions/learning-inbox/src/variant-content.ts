// The `content` of a `variant` candidate (plan 05 D13): canonical JSON describing a whole-personality
// change. `learning-inbox` stays ignorant of the evolution archive; it only knows this shape.
//
// Guarantees and their enforcers:
//   - `baseHash` of a variant candidate is `variantBaseHash(files)` ........ `submitCandidate`
//     (`store.ts`, variant branch); re-verified at promote by `promoteVariant`.
//   - unparseable or malformed content never promotes ....................... `parseVariantContent`
//     returns null and `promoteVariant` refuses `invalid` (`__tests__/promote-variant.test.ts`).

import { createHash } from 'node:crypto';

export interface VariantFileChange {
  /** `SOUL.md`, `toolset.yaml`, `config.yaml` or `skills/<id>.md`, relative to the personality dir. */
  rel: string;
  action: 'write' | 'remove';
  /** The variant's bytes. Present exactly when `action === 'write'`. */
  content?: string;
  /** sha256 of the live bytes the variant was measured against, or null when the file was absent. */
  baseHash: string | null;
}

export interface VariantHeldout {
  contender: number;
  live: number;
  n: number;
  verifiedShare: number;
  costPerPass: number;
}

export interface VariantCandidateContent {
  variantId: string;
  runId: string | null;
  /** The archive's live variant when this was submitted; reconcile moves the live pointer back to it. */
  baseVariantId: string | null;
  files: VariantFileChange[];
  /** Null for a restore (no measurement is claimed). */
  heldout: VariantHeldout | null;
  op: { kind: string; rationale: string } | null;
}

/** sha256 of the sorted `rel:baseHash` lines (`-` for an absent file). */
export function variantBaseHash(
  files: ReadonlyArray<Pick<VariantFileChange, 'rel' | 'baseHash'>>,
): string {
  const lines = files.map((f) => `${f.rel}:${f.baseHash ?? '-'}`).sort();
  return createHash('sha256').update(lines.join('\n'), 'utf8').digest('hex');
}

/** Code-unit order: deterministic across locales, unlike `localeCompare`. */
export function compareVariantRel(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

export function serializeVariantContent(content: VariantCandidateContent): string {
  const files = [...content.files].sort((a, b) => compareVariantRel(a.rel, b.rel));
  return JSON.stringify({ ...content, files });
}

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

function parseFile(v: unknown): VariantFileChange | null {
  if (!isRecord(v)) return null;
  const { rel, action, content, baseHash } = v;
  if (typeof rel !== 'string' || rel.length === 0) return null;
  if (baseHash !== null && typeof baseHash !== 'string') return null;
  if (action === 'write' && typeof content === 'string') return { rel, action, content, baseHash };
  if (action === 'remove' && content === undefined) return { rel, action, baseHash };
  return null;
}

function parseHeldout(v: unknown): VariantHeldout | null | undefined {
  if (v === null) return null;
  if (!isRecord(v)) return undefined;
  const { contender, live, n, verifiedShare, costPerPass } = v;
  if (
    typeof contender !== 'number' ||
    typeof live !== 'number' ||
    typeof n !== 'number' ||
    typeof verifiedShare !== 'number' ||
    typeof costPerPass !== 'number'
  ) {
    return undefined;
  }
  return { contender, live, n, verifiedShare, costPerPass };
}

/** Null for anything that is not a well-formed variant content: callers refuse `invalid`. */
export function parseVariantContent(raw: string): VariantCandidateContent | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!isRecord(parsed)) return null;
  const { variantId, runId, baseVariantId, files, heldout, op } = parsed;
  if (typeof variantId !== 'string' || variantId.length === 0) return null;
  if (runId !== null && typeof runId !== 'string') return null;
  if (baseVariantId !== null && typeof baseVariantId !== 'string') return null;
  if (!Array.isArray(files) || files.length === 0) return null;
  const out: VariantFileChange[] = [];
  for (const f of files) {
    const file = parseFile(f);
    if (!file) return null;
    out.push(file);
  }
  const h = parseHeldout(heldout);
  if (h === undefined) return null;
  let opOut: VariantCandidateContent['op'] = null;
  if (op !== null) {
    if (!isRecord(op) || typeof op.kind !== 'string' || typeof op.rationale !== 'string') {
      return null;
    }
    opOut = { kind: op.kind, rationale: op.rationale };
  }
  return { variantId, runId, baseVariantId, files: out, heldout: h, op: opOut };
}
