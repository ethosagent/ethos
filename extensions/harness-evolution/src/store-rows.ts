// Row shapes and parsers of the evolution archive's STRICT tables (split out of store.ts).
// JSON columns are validated here, never cast. Pure: no database handle, no I/O.

import { assertVariantPath, CONFIG_ALLOWLIST } from './surface';
import type {
  EvaluationRow,
  MutationOp,
  PromotionState,
  VariantManifest,
  VariantRelPath,
  VariantRow,
  VariantStatus,
} from './types';

const OP_KINDS: ReadonlySet<string> = new Set([
  'expression.rewrite',
  'toolset.remove',
  'toolset.restore',
  'skill.rewrite',
  'skill.create',
  'skill.remove',
  'config.set',
]);

export interface VariantDbRow {
  id: string;
  personality_id: string;
  parent_id: string | null;
  epoch: number;
  origin: VariantRow['origin'];
  manifest_json: string;
  op_json: string | null;
  status: VariantStatus;
  status_reason: string | null;
  tool_bucket: number | null;
  prompt_bucket: number | null;
  static_prompt_bytes: number | null;
  run_id: string | null;
  generation: number | null;
  promotion_state: PromotionState;
  candidate_id: string | null;
  created_at: string;
}

export interface EvalDbRow {
  id: string;
  variant_id: string;
  context_hash: string;
  split: EvaluationRow['split'];
  stage: EvaluationRow['stage'];
  suite_version: string;
  n: number;
  mean_score: number;
  passes: number;
  verified_share: number;
  cost_usd: number;
  stopped_by: string;
  created_at: string;
}

// --- row mapping (own STRICT tables; JSON columns are validated, not cast) ----

export function toVariant(r: VariantDbRow): VariantRow {
  return {
    id: r.id,
    personalityId: r.personality_id,
    parentId: r.parent_id,
    epoch: r.epoch,
    origin: r.origin,
    manifest: parseManifest(r.manifest_json),
    op: r.op_json === null ? null : parseOp(r.op_json),
    status: r.status,
    statusReason: r.status_reason,
    toolBucket: r.tool_bucket,
    promptBucket: r.prompt_bucket,
    staticPromptBytes: r.static_prompt_bytes,
    runId: r.run_id,
    generation: r.generation,
    promotionState: r.promotion_state,
    candidateId: r.candidate_id,
    createdAt: r.created_at,
  };
}

export function toEvaluation(r: EvalDbRow): EvaluationRow {
  return {
    id: r.id,
    variantId: r.variant_id,
    contextHash: r.context_hash,
    split: r.split,
    stage: r.stage,
    suiteVersion: r.suite_version,
    n: r.n,
    meanScore: r.mean_score,
    passes: r.passes,
    verifiedShare: r.verified_share,
    costUsd: r.cost_usd,
    stoppedBy: r.stopped_by,
    createdAt: r.created_at,
  };
}

export function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

export function parseManifest(text: string): VariantManifest['files'] {
  // Every key is vetted by `assertVariantPath`, so the map holds only allowlisted paths.
  const raw: unknown = JSON.parse(text);
  if (!isRecord(raw)) throw new Error('archive: manifest_json is not an object');
  const files: Record<VariantRelPath, string | null> = Object.create(null);
  for (const [k, v] of Object.entries(raw)) {
    assertVariantPath(k);
    if (v !== null && typeof v !== 'string')
      throw new Error(`archive: manifest entry ${k} is invalid`);
    files[k] = v;
  }
  return files;
}

function parseOp(text: string): MutationOp {
  const raw: unknown = JSON.parse(text);
  if (!isRecord(raw) || typeof raw.kind !== 'string' || !OP_KINDS.has(raw.kind)) {
    throw new Error('archive: op_json is not a MutationOp');
  }
  const bad = (what: string): never => {
    throw new Error(`archive: op_json ${String(raw.kind)}: invalid ${what}`);
  };
  const rationale = typeof raw.rationale === 'string' ? raw.rationale : bad('rationale');
  const file = (): VariantRelPath => {
    if (typeof raw.file !== 'string') return bad('file');
    assertVariantPath(raw.file);
    return raw.file;
  };
  const str = (key: 'text' | 'content' | 'value'): string => {
    const v = raw[key];
    return typeof v === 'string' ? v : bad(key);
  };
  const tools = (): string[] => {
    const v = raw.tools;
    return Array.isArray(v) && v.every((t): t is string => typeof t === 'string')
      ? v
      : bad('tools');
  };
  switch (raw.kind) {
    case 'expression.rewrite':
      return { kind: raw.kind, text: str('text'), rationale };
    case 'toolset.remove':
    case 'toolset.restore':
      return { kind: raw.kind, tools: tools(), rationale };
    case 'skill.rewrite':
    case 'skill.create':
      return { kind: raw.kind, file: file(), content: str('content'), rationale };
    case 'skill.remove':
      return { kind: raw.kind, file: file(), rationale };
    case 'config.set': {
      const key = CONFIG_ALLOWLIST.find((k) => k === raw.key);
      if (key === undefined) return bad('key');
      return { kind: raw.kind, key, value: str('value'), rationale };
    }
    default:
      return bad('kind');
  }
}

export function parseStringArray(text: string): string[] {
  const raw: unknown = JSON.parse(text);
  return Array.isArray(raw) ? raw.filter((x): x is string => typeof x === 'string') : [];
}
