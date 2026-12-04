// The inbox's view of a `variant` candidate (plan 05 Task F3, D13): the files it writes or removes, a
// per-file unified diff of live against the variant, and the held-out scorecard. The file list and the
// win come from the server (`LearningCandidateView.files` / `.variant`), nothing is re-parsed here.
//
// Not shown: the playbook hash and the lessons that mention removed tools (plan D18.4). They need the
// experience flywheel's `playbookReader` port, which is not in this tree; nothing here claims them.

import type { LearningCandidateView } from '@ethosagent/web-contracts';
import { useQuery } from '@tanstack/react-query';
import { heldoutScorecard, refusalMessage } from '../../lib/evolution';
import { rpc } from '../../rpc';
import { DiffView } from './DiffView';

type Files = Array<{ rel: string; before: string | null; after: string | null }>;

export function VariantReviewView({
  candidate,
  diff,
  diffError,
}: {
  candidate: LearningCandidateView;
  /** The per-file before/after, or null while it loads or when it cannot be had. */
  diff: Files | null;
  diffError: string | null;
}) {
  const card = heldoutScorecard(candidate.variant?.heldout ?? null);
  return (
    <>
      <ul className="learning-sub" data-testid="learning-variant-files">
        {candidate.files.map((f) => (
          <li key={f.rel}>
            <span className="learning-mono">{f.rel}</span> —{' '}
            {f.action === 'write' ? 'rewritten' : 'removed'}
          </li>
        ))}
      </ul>
      {card ? (
        <div className="learning-kv" data-testid="learning-variant-scorecard">
          {card.map((row) => (
            <span key={row.label} className="learning-chip">
              {row.label} <span className="learning-mono">{row.value}</span>
            </span>
          ))}
        </div>
      ) : (
        <div className="learning-sub" data-testid="learning-variant-no-win">
          A restore: no held-out measurement is claimed. Approving it puts the live personality back
          to that earlier version.
        </div>
      )}
      {diffError ? (
        <div className="learning-sub" role="alert" data-testid="learning-variant-diff-error">
          {diffError}
        </div>
      ) : null}
      {diff?.map((f) => (
        <div key={f.rel}>
          <div className="learning-sub learning-mono">{f.rel}</div>
          <DiffView before={f.before} after={f.after ?? ''} core={null} />
        </div>
      ))}
    </>
  );
}

export function VariantReview({ candidate }: { candidate: LearningCandidateView }) {
  const v = candidate.variant;
  const enabled = v !== null && v.baseVariantId !== null;
  const q = useQuery({
    queryKey: ['evolution', 'diff', v?.baseVariantId, v?.variantId],
    queryFn: () => rpc.evolution.diff({ a: v?.baseVariantId ?? '', b: v?.variantId ?? '' }),
    enabled,
    retry: false,
  });
  return (
    <VariantReviewView
      candidate={candidate}
      diff={q.data ? q.data.files : null}
      diffError={q.error ? refusalMessage(q.error) : null}
    />
  );
}
