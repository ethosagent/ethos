import type {
  EvolutionRefusalCode,
  EvolutionTreeNode,
  LearningCandidateView,
} from '@ethosagent/web-contracts';
import { EVOLUTION_REFUSAL_CODES } from '@ethosagent/web-contracts';
import { formatScore } from './learning';

// Pure derivations behind the Lineage tab, the Learning tab's evolution switch and the inbox's variant
// view (plan 05 Tasks F3, F4). No React, no fetching: the same split `learning.ts` uses.
// State is always an icon AND a word, never colour alone (DESIGN.md "Semantic colors").

export type Tone = 'ok' | 'bad' | 'wait' | 'muted';

export interface NodeBadge {
  icon: '✓' | '✗' | '⏳' | '·';
  word: string;
  tone: Tone;
}

/** What a node is, in one badge: its promotion outcome wins over its admission status. */
export function nodeBadge(
  n: Pick<EvolutionTreeNode, 'status' | 'promotionState' | 'live' | 'reason'>,
): NodeBadge {
  if (n.live) return { icon: '✓', word: 'live', tone: 'ok' };
  switch (n.promotionState) {
    case 'promoted':
      return { icon: '✓', word: 'promoted', tone: 'ok' };
    case 'pending':
      return { icon: '⏳', word: 'in inbox', tone: 'wait' };
    case 'rolled_back':
      return { icon: '✗', word: 'rolled back', tone: 'bad' };
    case 'stale':
      return { icon: '✗', word: 'stale', tone: 'muted' };
    default:
      break;
  }
  switch (n.status) {
    case 'root':
      return { icon: '·', word: 'root', tone: 'muted' };
    case 'admitted':
      return { icon: '✓', word: 'admitted', tone: 'ok' };
    case 'rejected':
      return { icon: '✗', word: n.reason === 'smoke' ? 'failed smoke' : 'rejected', tone: 'bad' };
    case 'invalid':
      return { icon: '✗', word: 'invalid', tone: 'bad' };
    case 'deferred':
      return { icon: '⏳', word: 'deferred', tone: 'wait' };
  }
}

/** `train 0.62 · held-out 0.70`: the two chips beside a node. */
export function scoreChips(n: Pick<EvolutionTreeNode, 'alphaTrain' | 'alphaHeldout'>): {
  train: string;
  heldout: string;
} {
  return {
    train: `train ${formatScore(n.alphaTrain)}`,
    heldout: `held-out ${formatScore(n.alphaHeldout)}`,
  };
}

/** Ancestors of the live variant, the epoch roots, and variants that were promoted before (D20). */
export function restorableIds(nodes: readonly EvolutionTreeNode[]): Set<string> {
  const byId = new Map(nodes.map((n) => [n.id, n]));
  const out = new Set<string>();
  for (const n of nodes) {
    if (
      n.status === 'root' ||
      n.promotionState === 'promoted' ||
      n.promotionState === 'rolled_back'
    ) {
      out.add(n.id);
    }
  }
  for (const n of nodes) {
    if (!n.live) continue;
    for (
      let at: EvolutionTreeNode | undefined = n;
      at;
      at = at.parentId ? byId.get(at.parentId) : undefined
    ) {
      out.add(at.id);
    }
  }
  return new Set(
    [...out].filter((id) => {
      const n = byId.get(id);
      return (
        n !== undefined &&
        !n.live &&
        n.promotionState !== 'pending' &&
        (n.status === 'root' || n.status === 'admitted')
      );
    }),
  );
}

/** Send needs a held-out score on an admitted contender; the server still checks the recorded win. */
export function canSend(
  n: Pick<EvolutionTreeNode, 'status' | 'promotionState' | 'alphaHeldout'>,
): boolean {
  return (
    n.status === 'admitted' &&
    n.alphaHeldout !== null &&
    (n.promotionState === 'none' || n.promotionState === 'rejected' || n.promotionState === 'stale')
  );
}

const REFUSAL_TEXT: Record<EvolutionRefusalCode, string> = {
  not_found: 'Not found.',
  evolution_disabled: 'Harness evolution is off. Turn it on in Settings, Automation, Evolution.',
  not_opted_in:
    'This personality is not opted in. Use Evolve this personality on its Learning tab.',
  built_in: 'Built-in personalities are not evolved. Duplicate it first.',
  no_heldout_win: 'No recorded held-out win for this variant under the current suite.',
  already_sent: 'This variant is already in the inbox or promoted.',
  already_live: 'That variant is already live.',
  not_eligible: 'This variant cannot be sent or restored in its current state.',
  live_drifted: 'The live personality changed since the win was measured. Run the search again.',
  nothing_to_send: 'The variant equals the live personality.',
  surface: 'The variant no longer passes today’s surface checks.',
  stale: 'The live personality changed since this was submitted.',
  no_suite:
    'No eval suite found for this win: the run that recorded it stored no suite files, or they are gone. Send from the CLI with --tasks and --expected.',
  ambiguous_variant: 'That id matches more than one variant.',
  unavailable: 'Harness evolution is not available in this host.',
  locked: 'A file in this variant is locked. Unlock it, then try again.',
  live_edited: 'The live personality was edited since this was submitted.',
  no_parent: 'This variant has no parent to compare with.',
  config_invalid: 'The constitution is malformed. Fix ~/.ethos/constitution.yaml, then retry.',
};

/** A sentence for an RPC failure: the plan's `{ code, reasons }` body when present, else the message. */
export function refusalMessage(err: unknown): string {
  const data = typeof err === 'object' && err !== null && 'data' in err ? err.data : null;
  const code =
    typeof data === 'object' && data !== null && 'code' in data && typeof data.code === 'string'
      ? data.code
      : null;
  const known = EVOLUTION_REFUSAL_CODES.find((c) => c === code);
  const reasons =
    typeof data === 'object' &&
    data !== null &&
    'reasons' in data &&
    Array.isArray(data.reasons) &&
    data.reasons.every((r: unknown) => typeof r === 'string')
      ? data.reasons.filter((r: unknown): r is string => typeof r === 'string')
      : [];
  if (known) return [REFUSAL_TEXT[known], ...reasons].join(' ');
  return err instanceof Error ? err.message : 'The request failed.';
}

export interface MetricsInputView {
  bestHeldout: Array<{ value: number }>;
  costMedian: number | null;
  promoted: number;
  rolledBack: number;
  rollbackRate: number | null;
  admissionRate: number | null;
  quota: Array<{ suiteVersion: string; used: number; max: number }>;
  winShare: { better: number; novelty: number; wins: number };
}

const pct = (n: number | null): string => (n === null ? '—' : `${Math.round(n * 100)}%`);

/** The metrics strip: label, value, and the target the plan states beside it. */
export function metricsStrip(
  m: MetricsInputView,
): Array<{ label: string; value: string; note: string }> {
  const best = m.bestHeldout.at(-1);
  const quota = m.quota.at(-1);
  return [
    {
      label: 'Best held-out',
      value: best ? best.value.toFixed(2) : '—',
      note: 'should not fall across promotions',
    },
    {
      label: 'Cost per generation',
      value: m.costMedian === null ? '—' : `$${m.costMedian.toFixed(2)} median`,
      note: 'at or under the generation cap',
    },
    {
      label: 'Rolled back',
      value: m.promoted === 0 ? '—' : `${m.rolledBack} of ${m.promoted} (${pct(m.rollbackRate)})`,
      note: 'target 10% or less',
    },
    { label: 'Admission', value: pct(m.admissionRate), note: 'healthy 10 to 40%' },
    {
      label: 'Held-out quota',
      value: quota ? `${quota.used}/${quota.max}` : '0 used',
      note: 'per suite version',
    },
    {
      label: 'Wins',
      value: `${m.winShare.better} better · ${m.winShare.novelty} novelty`,
      note: 'why winners were admitted',
    },
  ];
}

/** `evolution:<run>:<variant>` or `restore:<variant>` on a variant candidate; null for anything else. */
export function variantIdOfCandidate(
  c: Pick<LearningCandidateView, 'variant' | 'evidence'>,
): string | null {
  if (c.variant) return c.variant.variantId;
  const m = /^(?:evolution:[^:]*:|restore:)([0-9a-f]+)$/.exec(c.evidence.ref ?? '');
  return m?.[1] ?? null;
}

/** The held-out scorecard rows of a variant candidate; null for a restore (no win is claimed). */
export function heldoutScorecard(
  h: NonNullable<LearningCandidateView['variant']>['heldout'],
): Array<{ label: string; value: string }> | null {
  if (h === null) return null;
  return [
    { label: 'Contender', value: h.contender.toFixed(2) },
    { label: 'Live', value: h.live.toFixed(2) },
    { label: 'Held-out tasks', value: String(h.n) },
    { label: 'Verified share', value: pct(h.verifiedShare) },
    { label: 'Cost per pass', value: `$${h.costPerPass.toFixed(3)}` },
  ];
}

/** The whole `evolution.personalities` list with `id` added or removed (the switch writes it back whole). */
export function togglePersonality(list: readonly string[], id: string, on: boolean): string[] {
  const without = list.filter((x) => x !== id);
  return on ? [...without, id] : without;
}

export interface EvolveSwitchState {
  checked: boolean;
  disabled: boolean;
  note: string | null;
}

/**
 * "Evolve this personality". An absent list leaves it off. A built-in is disabled, matching
 * `requireMutable` and the harness gate (`evolutionGate`, packages/wiring/src/harness.ts).
 */
export function evolveSwitchState(input: {
  personalities: readonly string[] | undefined;
  id: string;
  builtin: boolean;
  globallyEnabled: boolean;
}): EvolveSwitchState {
  if (input.builtin) {
    return {
      checked: false,
      disabled: true,
      note: 'Built-in personalities are not evolved. Duplicate it first.',
    };
  }
  return {
    checked: input.personalities?.includes(input.id) ?? false,
    disabled: false,
    note: input.globallyEnabled
      ? null
      : 'Harness evolution is off. Turn it on in Settings, Automation, Evolution.',
  };
}
