import { join } from 'node:path';
import type { Storage } from '@ethosagent/types';
import { candidateDir } from './paths';
import { isValidLessonEntry, parseEntries, parseLessonDeltaValue } from './playbook';
import type { PromoteDeps, PromoteOptions, PromoteResult } from './promote';
import type { LessonRecord } from './promote-lesson';
import { type LearningCandidate, updateCandidate } from './store';

// The `promotion.json` record types, its path, its parse and its one writer, plus the shared refusal
// helper. Split from `promote.ts` (type-only import back); promote*.ts all write through here.

/** What a promotion replaced, kept beside the candidate as `promotion.json`. */
export type PromotionRecord =
  | {
      kind: 'skill';
      destination: string;
      /** `snapshot` → the replaced bytes are in `prior.md`; `absent` → it was a create. */
      prior: 'snapshot' | 'absent';
      /** sha256 of the bytes promotion wrote. Rollback refuses when the live file differs. */
      promotedHash: string;
      promotedAt: string;
    }
  | {
      kind: 'expression';
      destination: string;
      /** The revision `evolveExpression` returned. */
      revisionId: string;
      /** The snapshot rollback reverts to. */
      prevExpressionRef: string;
      promotedAt: string;
    }
  | VariantRecord
  | LessonRecord;

/** One file of a promoted variant. `n` indexes its snapshot `candidates/<id>/prior/<n>`. */
export interface VariantRecordFile {
  rel: string;
  abs: string;
  n: number;
  action: 'write' | 'remove';
  prior: 'snapshot' | 'absent';
  /** sha256 of the bytes written; null for a remove, or for SOUL.md until it is applied. */
  promotedHash: string | null;
}

export interface VariantRecord {
  kind: 'variant';
  variantId: string;
  destination: string;
  /** Apply order: skills, definition files, SOUL.md. */
  files: VariantRecordFile[];
  /** The Expression revision, when SOUL.md was part of the variant and has been applied. */
  soul: { revisionId: string; prevExpressionRef: string } | null;
  promotedAt: string;
}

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
    case 'lesson': {
      const { delta, appliedAdds, removed } = parsed;
      const parsedDelta = parseLessonDeltaValue(delta);
      const adds = parseEntries(appliedAdds);
      const gone = parseEntries(removed);
      if (parsedDelta === null || adds === null || gone === null) return null;
      if (!adds.every(isValidLessonEntry) || !gone.every(isValidLessonEntry)) return null;
      return {
        kind,
        destination,
        delta: parsedDelta,
        appliedAdds: adds,
        removed: gone,
        promotedAt,
      };
    }
    default:
      return null;
  }
}

export function promotionRecordPath(dataDir: string, candidateId: string): string {
  return join(candidateDir(dataDir, candidateId), 'promotion.json');
}

/** The one writer of `promotion.json`; callers write it BEFORE the first live write. */
export async function writeRecord(
  storage: Storage,
  dataDir: string,
  candidateId: string,
  record: PromotionRecord,
): Promise<void> {
  await storage.writeAtomic(
    promotionRecordPath(dataDir, candidateId),
    `${JSON.stringify(record, null, 2)}\n`,
  );
}

export function withReason(summary: string, reason: string | undefined): string {
  return reason ? `${summary} — ${reason}` : summary;
}

/** A refusal that marks the candidate `invalid` or `stale` and audits it. */
export async function refuse(
  deps: PromoteDeps,
  candidate: LearningCandidate,
  code: 'invalid' | 'stale',
  reason: string,
  opts: PromoteOptions,
): Promise<PromoteResult> {
  const updated = await updateCandidate(
    deps.storage,
    deps.dataDir,
    candidate.id,
    { status: code, actor: opts.actor, reason },
    deps.now ?? Date.now,
  );
  return { ok: false, code, reason, candidate: updated };
}
