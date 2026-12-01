import type { PromotionRecord, VariantRecord, VariantRecordFile } from './promote';

// Structural parse of `promotion.json`, split from `promote.ts` (pure move; type-only import back).

const isObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

function parseRecordFile(v: unknown): VariantRecordFile | null {
  if (!isObject(v)) return null;
  const { rel, abs, n, action, prior, promotedHash } = v;
  if (typeof rel !== 'string' || typeof abs !== 'string') return null;
  if (typeof n !== 'number' || !Number.isInteger(n) || n < 0) return null;
  if (action !== 'write' && action !== 'remove') return null;
  if (prior !== 'snapshot' && prior !== 'absent') return null;
  if (promotedHash !== null && typeof promotedHash !== 'string') return null;
  return { rel, abs, n, action, prior, promotedHash };
}

/** Structural check of `promotion.json`; a record that does not fit is `null`, never a throw later. */
export function parsePromotionRecord(parsed: unknown): PromotionRecord | null {
  if (!isObject(parsed)) return null;
  const { kind, destination, promotedAt } = parsed;
  if (typeof destination !== 'string' || typeof promotedAt !== 'string') return null;
  switch (kind) {
    case 'skill': {
      const { prior, promotedHash } = parsed;
      if ((prior !== 'snapshot' && prior !== 'absent') || typeof promotedHash !== 'string') {
        return null;
      }
      return { kind, destination, prior, promotedHash, promotedAt };
    }
    case 'expression': {
      const { revisionId, prevExpressionRef } = parsed;
      if (typeof revisionId !== 'string' || typeof prevExpressionRef !== 'string') return null;
      return { kind, destination, revisionId, prevExpressionRef, promotedAt };
    }
    case 'variant': {
      const { variantId, files, soul } = parsed;
      if (typeof variantId !== 'string' || !Array.isArray(files)) return null;
      const parsedFiles: VariantRecordFile[] = [];
      for (const f of files) {
        const file = parseRecordFile(f);
        if (!file) return null;
        parsedFiles.push(file);
      }
      let parsedSoul: VariantRecord['soul'] = null;
      if (soul !== null) {
        if (!isObject(soul)) return null;
        const { revisionId, prevExpressionRef } = soul;
        if (typeof revisionId !== 'string' || typeof prevExpressionRef !== 'string') return null;
        parsedSoul = { revisionId, prevExpressionRef };
      }
      return { kind, variantId, destination, files: parsedFiles, soul: parsedSoul, promotedAt };
    }
    default:
      return null;
  }
}
