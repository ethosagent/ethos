import {
  EthosError,
  type EvidenceRow,
  type Goal,
  type GoalAttempt,
  type GoalStatus,
  type Verdict,
} from '@ethosagent/types';
import { plain } from './goal-review-cli';

// `ethos goals evidence <id> [<sha>]`: what was checked for a goal and the bytes behind each result.
// The list is per criterion (status, strength, method, the evidence rows with their content hashes), taken
// from the latest verdict; the blob is read only through one of THIS goal's rows, by id or by content-hash
// prefix, and printed as text with control characters removed (a worker or a judge wrote it).
//
// What this guarantees, and what enforces it (rule 12):
//   - a blob is read only through its goal's own row ... `findEvidenceRow`; pinned by "another goal's
//       evidence is not found" in __tests__/goals-evidence-command.test.ts.
//   - purged, missing and tampered bytes are refused with the web's meaning (410 / 404 / 500) ...
//       `readEvidenceText`; pinned by the three refusal tests there.
//   - printed bytes are capped and carry no terminal control characters ... `readEvidenceText` / `plain`;
//       pinned by "caps the text" and "strips terminal control characters".
//   - prune touches terminal goals only ........................................ `terminalGoals`
//       (completed | exhausted | failed | cancelled); pinned by "prunes terminal goals only" in
//       __tests__/goals-evidence-prune.test.ts. Which rows and blobs go (never a lock payload or baseline,
//       never a blob another live row names) is `EvidenceStore.prune`; pinned by evidence-store.test.ts.
//
// Limitation (no enforcer): `operator: true` is right only because `ethos goals` is an operator-local
// command (same as `approveShownDraft`); never wire this into a channel path.

/** What `EvidenceStore.prune` returns (structural: apps do not import goal-verifier). */
export interface EvidencePruneCounts {
  purged: number;
  keptShared: number;
  blobsRemoved: number;
  bytesFreed: number;
}

/** `ethos goals evidence prune`: the retention default, the goals to choose from, and the one pruner. */
export interface EvidencePruneDeps {
  /** `goals.verifier.evidenceRetentionDays`. */
  retentionDays: number;
  goals: () => readonly Goal[];
  run(i: { goalIds: string[]; olderThanMs: number; dryRun: boolean }): Promise<EvidencePruneCounts>;
}

const TERMINAL: ReadonlySet<GoalStatus> = new Set([
  'completed',
  'exhausted',
  'failed',
  'cancelled',
]);

/** Goals whose evidence may be pruned: finished ones. A goal in review, approval or any run state is not. */
export function terminalGoals(goals: readonly Goal[]): Goal[] {
  return goals.filter((g) => TERMINAL.has(g.status));
}

/** The most evidence text one command prints; the rest is reported as cut. */
export const EVIDENCE_PRINT_CAP = 64 * 1024;
const MIN_SHA_PREFIX = 8;

export interface EvidenceBytesReader {
  read(
    row: EvidenceRow,
    opts: { operator: boolean },
  ): Promise<{ text: string } | { refused: 'redacted' | 'purged' | 'missing' | 'hash_mismatch' }>;
}

const notFound = (cause: string): EthosError =>
  new EthosError({
    code: 'NOT_FOUND',
    cause,
    action: 'List the goal evidence with `ethos goals evidence <goal id>`.',
  });

/** The row of THIS goal named by evidence id or by a content-hash prefix (8+ hex). */
export function findEvidenceRow(
  rows: readonly EvidenceRow[],
  goalId: string,
  key: string,
): EvidenceRow {
  const own = rows.filter((r) => r.goalId === goalId);
  const byId = own.find((r) => r.id === key);
  if (byId) return byId;
  const bySha = /^[0-9a-f]+$/.test(key) && key.length >= MIN_SHA_PREFIX;
  const hits = bySha ? own.filter((r) => r.contentSha256.startsWith(key)) : [];
  const hashes = new Set(hits.map((r) => r.contentSha256));
  if (hashes.size > 1) {
    throw new EthosError({
      code: 'INVALID_INPUT',
      cause: `"${key}" matches more than one evidence blob`,
      action: 'Give a longer hash prefix, or the evidence id.',
    });
  }
  const hit = hits[0];
  if (!hit) throw notFound(`evidence "${plain(key)}" not found for goal ${goalId}`);
  return hit;
}

export async function readEvidenceText(
  reader: EvidenceBytesReader | undefined,
  row: EvidenceRow,
): Promise<{ text: string; cut: boolean }> {
  if (!reader) {
    throw new EthosError({
      code: 'NOT_CONFIGURED',
      cause: 'Evidence bytes are not available on this host (no evidence store was composed).',
      action:
        'List the rows with `ethos goals evidence <goal id>`; the bytes need a host with a goal store.',
    });
  }
  const out = await reader.read(row, { operator: true });
  if ('refused' in out) {
    if (out.refused === 'purged') {
      throw notFound(`evidence ${row.id} was purged (the bytes are gone, the row is kept)`);
    }
    if (out.refused === 'missing') throw notFound(`the bytes of evidence ${row.id} are missing`);
    throw new EthosError({
      code: 'INTERNAL',
      cause: `evidence ${row.id} could not be read safely (${out.refused})`,
      action: 'The stored bytes no longer match their hash; do not trust them.',
    });
  }
  const cut = out.text.length > EVIDENCE_PRINT_CAP;
  return { text: plain(cut ? out.text.slice(0, EVIDENCE_PRINT_CAP) : out.text), cut };
}

const short = (r: EvidenceRow): string =>
  `${r.kind}  ${r.id}  sha256:${r.contentSha256.slice(0, 12)}  ${r.bytes} bytes` +
  `${r.redacted ? '  redacted' : ''}${r.truncated ? '  truncated' : ''}${r.purgedAt !== null ? '  purged' : ''}`;

function latestVerdict(attempts: readonly GoalAttempt[]): { n: number; verdict: Verdict } | null {
  const withVerdict = attempts.filter((a) => a.verdict !== null);
  const last = withVerdict.reduce<GoalAttempt | null>((a, b) => (a && a.n > b.n ? a : b), null);
  return last?.verdict ? { n: last.n, verdict: last.verdict } : null;
}

export interface EvidenceView {
  attemptN: number | null;
  criteria: Array<{
    id: string;
    status: string;
    strength: string | null;
    method: string | null;
    evidence: EvidenceRow[];
  }>;
  claimed: EvidenceRow[];
}

export function evidenceView(
  attempts: readonly GoalAttempt[],
  rows: readonly EvidenceRow[],
): EvidenceView {
  const shown = latestVerdict(attempts);
  const mine = rows.filter((r) => shown === null || r.attemptN === null || r.attemptN === shown.n);
  return {
    attemptN: shown?.n ?? null,
    criteria: (shown?.verdict.perCriterion ?? []).map((c) => ({
      id: c.id,
      status: c.status ?? (c.pass ? 'pass' : 'fail'),
      strength: c.strength ?? null,
      method: c.method ?? null,
      evidence: mine.filter(
        (r) => r.producer !== 'worker' && (c.evidenceIds?.includes(r.id) || r.criterionId === c.id),
      ),
    })),
    claimed: mine.filter((r) => r.producer === 'worker'),
  };
}

export function formatEvidence(goal: Goal, view: EvidenceView): string[] {
  const lines = [
    `Goal ${goal.id}  "${plain(goal.title)}"   ${goal.status}   verification: ${goal.verificationLevel ?? 'unverified'}` +
      `${view.attemptN === null ? '' : `   (attempt ${view.attemptN})`}`,
  ];
  if (view.criteria.length === 0) lines.push('  No verdict recorded yet.');
  for (const c of view.criteria) {
    lines.push(
      `  ${plain(c.id)}  ${c.status}  ${[c.strength, c.method].filter(Boolean).join('  ')}`.trimEnd(),
    );
    for (const r of c.evidence) lines.push(`    ${short(r)}`);
  }
  if (view.claimed.length > 0) {
    lines.push('  Claimed by the agent (not proof):');
    for (const r of view.claimed) lines.push(`    ${short(r)}`);
  }
  lines.push('Read one with: ethos goals evidence <goal id> <evidence id or sha256 prefix>');
  return lines;
}
