// `VariantInboxPort` over the learning inbox's candidate store (plan 05 D13, D15).
//
// The harness engine never imports learning-inbox; this file is where a `VariantSubmission` becomes a
// `variant` candidate (`submitCandidate`, origin `evolution`) and where the inbox's candidates are
// read back for `reconcilePromotions`. It decides nothing: promotion is `promote()`'s alone, and a
// `variant` is never auto-promoted (`autoPromotionDecision`, auto-promotion.test.ts "R5").

import type { InboxVariantView, VariantInboxPort } from '@ethosagent/harness-evolution';
import {
  listCandidates,
  parseVariantContent,
  serializeVariantContent,
  submitCandidate,
} from '@ethosagent/learning-inbox';
import type { Storage } from '@ethosagent/types';

export interface VariantCandidateView {
  files: Array<{ rel: string; action: 'write' | 'remove' }>;
  variant: {
    variantId: string;
    baseVariantId: string | null;
    heldout: {
      contender: number;
      live: number;
      n: number;
      verifiedShare: number;
      costPerPass: number;
    } | null;
  } | null;
}

/** What the web inbox shows of a `variant` candidate's content (`toCandidateView`); empty when unparseable. */
export function variantViewOf(content: string): VariantCandidateView {
  const c = parseVariantContent(content);
  if (!c) return { files: [], variant: null };
  return {
    files: c.files.map((f) => ({ rel: f.rel, action: f.action })),
    variant: { variantId: c.variantId, baseVariantId: c.baseVariantId, heldout: c.heldout },
  };
}

export function createVariantInbox(deps: { storage: Storage; dataDir: string }): VariantInboxPort {
  const { storage, dataDir } = deps;
  return {
    async submit(s) {
      const candidate = await submitCandidate(storage, dataDir, {
        kind: 'variant',
        op: 'update',
        personalityId: s.personalityId,
        origin: s.submitter?.origin ?? 'evolution',
        destination: s.destination,
        content: serializeVariantContent({
          variantId: s.variantId,
          runId: s.runId,
          baseVariantId: s.baseVariantId,
          files: s.files,
          heldout: s.heldout,
          op: s.op,
        }),
        evidence: { ref: s.evidenceRef, digest: s.digest },
        actor: s.submitter?.actor ?? 'harness',
      });
      return { candidateId: candidate.id };
    },

    async list(personalityId) {
      const candidates = await listCandidates(storage, dataDir, {
        kind: 'variant',
        ...(personalityId ? { personalityId } : {}),
      });
      const views: InboxVariantView[] = [];
      for (const c of candidates) {
        const content = parseVariantContent(c.content);
        if (!content) continue;
        views.push({
          candidateId: c.id,
          variantId: content.variantId,
          status: c.status,
          baseVariantId: content.baseVariantId,
          updatedAt: c.updatedAt,
        });
      }
      return views;
    },
  };
}
