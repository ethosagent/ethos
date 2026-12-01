// Read-only view builders behind `Harness.status | tree | show | diff` (plan 05 Task C5).
//
// Split out of harness.ts: each takes the archive (and blobs for `diff`) and returns plain data.
// They gate nothing and write nothing; the gate is `begin` in harness.ts, which every method
// runs first.

import {
  type EvaluationRow,
  type MutationOp,
  manifestDiff,
  type RunSummaryRow,
  type SQLiteEvolutionArchive,
  type VariantBlobs,
  type VariantRow,
} from '@ethosagent/harness-evolution';

export interface TreeNode {
  id: string;
  parentId: string | null;
  depth: number;
  status: VariantRow['status'];
  statusReason: string | null;
  epoch: number;
  opKind: MutationOp['kind'] | null;
  alpha: number | null;
  promotionState: VariantRow['promotionState'];
  live: boolean;
}

export interface StatusView {
  personalityId: string;
  live: string | null;
  variants: number;
  epochs: number;
  counts: Record<string, number>;
  bestId: string | null;
  bestAlpha: number | null;
}

export interface ShowView {
  variant: VariantRow;
  op: MutationOp | null;
  lineage: string[];
  alpha: number | null;
  files: string[];
}

export interface DiffView {
  a: string;
  b: string;
  changed: string[];
  files: Array<{ path: string; before: string | null; after: string | null }>;
}

export function statusView(a: SQLiteEvolutionArchive, personalityId: string): StatusView {
  const rows = a.variants(personalityId);
  const alphas = a.latestAlphas(personalityId);
  const counts: Record<string, number> = {};
  for (const r of rows) counts[r.status] = (counts[r.status] ?? 0) + 1;
  let bestId: string | null = null;
  let bestAlpha: number | null = null;
  for (const r of rows) {
    const alpha = alphas.get(r.id) ?? null;
    if (
      (r.status === 'root' || r.status === 'admitted') &&
      alpha !== null &&
      (bestAlpha === null || alpha > bestAlpha)
    ) {
      bestId = r.id;
      bestAlpha = alpha;
    }
  }
  return {
    personalityId,
    live: a.live(personalityId),
    variants: rows.length,
    epochs: new Set(rows.map((r) => r.epoch)).size,
    counts,
    bestId,
    bestAlpha,
  };
}

/** `rows` lets a caller that already read the variants (`lineageView`) avoid a second read. */
export function treeView(
  a: SQLiteEvolutionArchive,
  personalityId: string,
  rows: readonly VariantRow[] = a.variants(personalityId),
): { personalityId: string; nodes: TreeNode[] } {
  const alphas = a.latestAlphas(personalityId);
  const liveId = a.live(personalityId);
  const known = new Set(rows.map((r) => r.id));
  const kids = new Map<string | null, VariantRow[]>();
  for (const r of rows) {
    const key = r.parentId !== null && known.has(r.parentId) ? r.parentId : null;
    const list = kids.get(key);
    if (list) list.push(r);
    else kids.set(key, [r]);
  }
  const nodes: TreeNode[] = [];
  const walk = (parent: string | null, depth: number): void => {
    for (const r of kids.get(parent) ?? []) {
      nodes.push({
        id: r.id,
        parentId: r.parentId,
        depth,
        status: r.status,
        statusReason: r.statusReason,
        epoch: r.epoch,
        opKind: r.op?.kind ?? null,
        alpha: alphas.get(r.id) ?? null,
        promotionState: r.promotionState,
        live: r.id === liveId,
      });
      walk(r.id, depth + 1);
    }
  };
  walk(null, 0);
  return { personalityId, nodes };
}

export function showView(a: SQLiteEvolutionArchive, variant: VariantRow): ShowView {
  return {
    variant,
    op: variant.op,
    lineage: a.ancestorIds(variant.id),
    alpha: a.latestAlpha(variant.id, null)?.alpha ?? null,
    files: Object.entries(variant.manifest)
      .filter(([, h]) => h !== null)
      .map(([p]) => p)
      .sort(),
  };
}

export async function diffView(
  blobs: VariantBlobs,
  left: VariantRow,
  right: VariantRow,
): Promise<DiffView> {
  const changed = manifestDiff(
    { personalityId: left.personalityId, files: left.manifest },
    { personalityId: right.personalityId, files: right.manifest },
  );
  const [before, after] = await Promise.all([
    blobs.load(left.manifest),
    blobs.load(right.manifest),
  ]);
  return {
    a: left.id,
    b: right.id,
    changed,
    files: changed.map((path) => ({
      path,
      before: before[path] ?? null,
      after: after[path] ?? null,
    })),
  };
}

// --- web surfaces (plan 05 Task F2): the same archive reads, enriched for `evolution.*` ------------

export interface LineageNode extends TreeNode {
  alphaHeldout: number | null;
  children: string[];
  opRationale: string | null;
}

/** `treeView` plus each node's children, op rationale and latest held-out mean. */
export function lineageView(
  a: SQLiteEvolutionArchive,
  personalityId: string,
): { personalityId: string; nodes: LineageNode[] } {
  const variants = a.variants(personalityId);
  const base = treeView(a, personalityId, variants);
  const held = a.heldoutMeans(personalityId);
  const rationale = new Map(variants.map((r) => [r.id, r.op?.rationale ?? null]));
  const kids = new Map<string, string[]>();
  for (const n of base.nodes) {
    if (n.parentId === null) continue;
    const list = kids.get(n.parentId);
    if (list) list.push(n.id);
    else kids.set(n.parentId, [n.id]);
  }
  return {
    personalityId,
    nodes: base.nodes.map((n) => ({
      ...n,
      alphaHeldout: held.get(n.id) ?? null,
      children: kids.get(n.id) ?? [],
      opRationale: rationale.get(n.id) ?? null,
    })),
  };
}

export interface OverviewView {
  personalityId: string;
  liveVariantId: string | null;
  runs: RunSummaryRow[];
  /** Held-out queries used against the newest suite version that has any. */
  quota: { used: number; max: number };
}

export function overviewView(
  a: SQLiteEvolutionArchive,
  personalityId: string,
  maxQueriesPerVersion: number,
): OverviewView {
  const bySuite = a.quotaBySuite(personalityId, maxQueriesPerVersion);
  const used = bySuite.at(-1)?.used ?? 0;
  return {
    personalityId,
    liveVariantId: a.live(personalityId),
    runs: a.runs(personalityId),
    quota: { used, max: maxQueriesPerVersion },
  };
}

export interface EvalSummary {
  stage: EvaluationRow['stage'];
  suiteVersion: string;
  n: number;
  meanScore: number;
  passes: number;
  verifiedShare: number;
  costUsd: number;
  createdAt: string;
}

export interface DetailView {
  variant: VariantRow;
  lineage: string[];
  latestTrain: EvalSummary | null;
  latestHeldout: EvalSummary | null;
  /** Every evaluation of this variant, summed. */
  costUsd: number;
  descriptor: {
    toolBucket: number | null;
    promptBucket: number | null;
    staticPromptBytes: number | null;
  };
  /** Why it was admitted: `better`, `pareto:N` or `cell:(x,y)`; null for roots and rejected children. */
  admittedFor: string | null;
}

const summary = (e: EvaluationRow): EvalSummary => ({
  stage: e.stage,
  suiteVersion: e.suiteVersion,
  n: e.n,
  meanScore: e.meanScore,
  passes: e.passes,
  verifiedShare: e.verifiedShare,
  costUsd: e.costUsd,
  createdAt: e.createdAt,
});

export function detailView(a: SQLiteEvolutionArchive, variant: VariantRow): DetailView {
  const evals = a.evaluationsOf(variant.id);
  const complete = (e: EvaluationRow): boolean => e.stoppedBy === 'complete';
  const train = evals.filter((e) => e.split === 'train' && complete(e)).at(-1);
  const heldout = evals.filter((e) => e.split === 'heldout' && complete(e)).at(-1);
  return {
    variant,
    lineage: a.ancestorIds(variant.id),
    latestTrain: train ? summary(train) : null,
    latestHeldout: heldout ? summary(heldout) : null,
    costUsd: evals.reduce((sum, e) => sum + e.costUsd, 0),
    descriptor: {
      toolBucket: variant.toolBucket,
      promptBucket: variant.promptBucket,
      staticPromptBytes: variant.staticPromptBytes,
    },
    admittedFor: variant.status === 'admitted' ? variant.statusReason : null,
  };
}
