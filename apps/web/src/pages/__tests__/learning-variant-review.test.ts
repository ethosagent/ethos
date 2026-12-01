import type { LearningCandidateView } from '@ethosagent/web-contracts';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { VariantReviewView } from '../learning/VariantReview';

// plan 05 Task F3: the inbox's variant view reads files and the held-out win from the server view.

function candidate(over: Partial<LearningCandidateView> = {}): LearningCandidateView {
  return {
    id: 'c-1',
    kind: 'variant',
    op: 'update',
    personalityId: 'coder',
    origin: 'evolution',
    destination: '/home/u/.ethos/personalities/coder',
    content: '{"not":"parsed client side"}',
    baseHash: 'h',
    evidence: { sessionIds: [], taskIds: [], digest: 'd', ref: 'evolution:r:v1' },
    targetCaseIds: [],
    files: [
      { rel: 'SOUL.md', action: 'write' },
      { rel: 'skills/old.md', action: 'remove' },
    ],
    variant: {
      variantId: 'v1',
      baseVariantId: 'base',
      heldout: { contender: 0.8, live: 0.5, n: 12, verifiedShare: 0.7, costPerPass: 0.02 },
    },
    status: 'pending_review',
    verdict: null,
    submittedAt: '2026-12-01T00:00:00.000Z',
    updatedAt: '2026-12-01T00:00:00.000Z',
    ...over,
  };
}

const render = (props: Parameters<typeof VariantReviewView>[0]) =>
  renderToStaticMarkup(createElement(VariantReviewView, props));

describe('VariantReviewView', () => {
  it('lists the server-provided files and never reads the raw content', () => {
    const html = render({ candidate: candidate(), diff: null, diffError: null });
    expect(html).toContain('SOUL.md');
    expect(html).toContain('rewritten');
    expect(html).toContain('skills/old.md');
    expect(html).toContain('removed');
    expect(html).not.toContain('parsed client side');
  });

  it('shows the held-out scorecard, contender against live', () => {
    const html = render({ candidate: candidate(), diff: null, diffError: null });
    expect(html).toContain('learning-variant-scorecard');
    for (const text of ['0.80', '0.50', '12', '70%', '$0.020']) expect(html).toContain(text);
  });

  it('says a restore claims no measurement', () => {
    const c = candidate({ variant: { variantId: 'v1', baseVariantId: 'base', heldout: null } });
    const html = render({ candidate: c, diff: null, diffError: null });
    expect(html).toContain('learning-variant-no-win');
    expect(html).not.toContain('learning-variant-scorecard');
  });

  it('renders a unified diff per file and the refusal sentence when the diff cannot be had', () => {
    const withDiff = render({
      candidate: candidate(),
      diff: [{ rel: 'SOUL.md', before: 'Be brief.\n', after: 'Be brief and kind.\n' }],
      diffError: null,
    });
    expect(withDiff).toContain('learning-diff-add');
    expect(withDiff).toContain('Be brief and kind.');
    const refused = render({
      candidate: candidate(),
      diff: null,
      diffError: 'Harness evolution is off.',
    });
    expect(refused).toContain('Harness evolution is off.');
  });
});
