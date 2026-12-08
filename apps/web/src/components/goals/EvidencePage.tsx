import type {
  EvidenceRowWire,
  GoalAttemptWire,
  GoalCheckLockWire,
} from '@ethosagent/web-contracts';
import { Button, Input } from 'antd';
import { type CSSProperties, type ReactNode, useState } from 'react';
import { type BlobState, EvidenceBlobPanel } from './EvidenceBlobPanel';
import { VerificationBadge, type VerificationLevel } from './VerificationBadge';

// The evidence page of a verified goal: what was checked, by what method, with which result, and the
// evidence behind each result. Stacked rows with hairlines (DESIGN.md "Cards earn existence"), mono for ids
// and hashes. Presentational: `GoalDetail` supplies the data (`goals.checks.get`, `goals.get`,
// `goals.evidence.list`), the blob (`goals.evidence.get`) and the reopen mutation (`goals.reopen`).
// Everything a worker wrote is shown under "Claimed by the agent", apart from the runner's and judges' proof.

type Verdict = NonNullable<GoalAttemptWire['verdict']>;
type Criterion = Verdict['perCriterion'][number];

export interface EvidencePageProps {
  goal: { id: string; status: string; verificationLevel?: VerificationLevel | null };
  lock: GoalCheckLockWire;
  /** `describeCheck` lines by check id (`goals.checks.get` `facts`). */
  facts: Record<string, string[]>;
  attempts: GoalAttemptWire[];
  evidence: EvidenceRowWire[];
  /** A `reopen` review exists (P15: once per goal). */
  reopened: boolean;
  blob: BlobState | null;
  busy: boolean;
  onOpen(evidenceId: string): void;
  onCloseBlob(): void;
  onReopen(reason: string): void;
}

const MONO = "'Geist Mono', monospace";
const NUM: CSSProperties = { fontVariantNumeric: 'tabular-nums' };
const LABEL: CSSProperties = {
  fontSize: 11,
  fontWeight: 500,
  color: 'var(--text-tertiary)',
  textTransform: 'uppercase',
  letterSpacing: '0.08em',
};
const ROW: CSSProperties = { padding: '10px 0', borderTop: '1px solid var(--border-subtle)' };

const STATUS_TONE: Record<string, string> = {
  pass: 'var(--success)',
  fail: 'var(--error)',
  contested: 'var(--warning)',
  unverifiable: 'var(--warning)',
};

const BANNERS: Record<string, string> = {
  test_infra_changed:
    'A locked file changed, or a changed path could not be read. The result was not trusted.',
  deps_changed: 'Dependencies or a lockfile changed during the work. Check what was added.',
  runner_config_changed:
    'Test runner, config or scripts changed during the work. Read the checks with care.',
  locked_tests_unseen: 'A locked test file ran no test case in the report.',
  infra_changed: 'Build or test tooling changed; no locked file depends on it.',
  lock_violation:
    'A locked file or the baseline no longer matches the lock. The result was not trusted.',
};

function Chip({ children, tone }: { children: ReactNode; tone: string }) {
  return (
    <span
      style={{
        display: 'inline-flex',
        padding: '1px 8px',
        borderRadius: 'var(--radius-sm)',
        fontSize: 11,
        fontWeight: 500,
        color: tone,
        background: `color-mix(in srgb, ${tone} 15%, transparent)`,
      }}
    >
      {children}
    </span>
  );
}

/** The DOM id of a criterion's row: the Judge Verdict box scrolls to it (`GoalDetail`). */
export const criterionAnchor = (criterionId: string): string => `evidence-criterion-${criterionId}`;

function statusOf(c: Criterion): string {
  return c.status ?? (c.pass ? 'pass' : 'fail');
}

function EvidenceLink({
  row,
  onOpen,
}: {
  row: EvidenceRowWire;
  onOpen(id: string): void;
}): ReactNode {
  return (
    <button
      type="button"
      data-testid={`evidence-link-${row.id}`}
      onClick={() => onOpen(row.id)}
      style={{
        background: 'none',
        border: 'none',
        padding: 0,
        marginRight: 12,
        cursor: 'pointer',
        fontFamily: MONO,
        fontSize: 12,
        color: 'var(--text-secondary)',
        textDecoration: 'underline',
      }}
    >
      {row.kind}
      {row.redacted ? ' (redacted)' : ''}
      {row.purgedAt !== null ? ' (purged)' : ''}
    </button>
  );
}

function CriterionRow({
  c,
  rows,
  facts,
  onOpen,
}: {
  c: Criterion;
  rows: EvidenceRowWire[];
  facts: string[];
  onOpen(id: string): void;
}): ReactNode {
  const status = statusOf(c);
  const links = rows.filter(
    (r) => r.producer !== 'worker' && (c.evidenceIds?.includes(r.id) || r.criterionId === c.id),
  );
  return (
    <div id={criterionAnchor(c.id)} data-testid={`criterion-${c.id}`} style={ROW}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
        <span style={{ fontFamily: MONO, ...NUM, fontSize: 13, color: 'var(--text-primary)' }}>
          {c.id}
        </span>
        <Chip tone={STATUS_TONE[status] ?? 'var(--text-secondary)'}>{status}</Chip>
        {c.strength === 'weak' && <Chip tone="var(--warning)">weak</Chip>}
        {c.strength === 'strong' && (
          <span style={{ fontSize: 11, color: 'var(--text-tertiary)' }}>strong</span>
        )}
        {c.method && (
          <span style={{ fontSize: 11, color: 'var(--text-tertiary)' }}>{c.method}</span>
        )}
      </div>
      {facts.map((f) => (
        <div
          key={f}
          style={{ fontFamily: MONO, ...NUM, fontSize: 12, color: 'var(--text-tertiary)' }}
        >
          {f}
        </div>
      ))}
      <div
        style={{
          fontSize: 12,
          color: 'var(--text-secondary)',
          whiteSpace: 'pre-wrap',
          wordBreak: 'break-word',
        }}
      >
        {c.evidence}
      </div>
      {(c.judges ?? []).map((j) => (
        <div key={j.alias} style={{ fontSize: 12, color: 'var(--text-secondary)', marginTop: 4 }}>
          <span style={{ fontFamily: MONO }}>{j.alias}</span>{' '}
          <Chip tone="var(--text-secondary)">{j.family}</Chip>{' '}
          {j.error ? `error: ${j.error}` : j.met === null ? 'no vote' : j.met ? 'met' : 'not met'}
          {j.rationale ? ` · ${j.rationale}` : ''}
        </div>
      ))}
      {links.length > 0 && (
        <div data-testid={`criterion-evidence-${c.id}`} style={{ marginTop: 4 }}>
          {links.map((r) => (
            <EvidenceLink key={r.id} row={r} onOpen={onOpen} />
          ))}
        </div>
      )}
    </div>
  );
}

export function EvidencePage(p: EvidencePageProps): ReactNode {
  const withVerdict = p.attempts.filter((a) => a.verdict !== null);
  const latest = withVerdict.reduce<GoalAttemptWire | null>(
    (a, b) => (a && a.n > b.n ? a : b),
    null,
  );
  const [picked, setPicked] = useState<number | null>(null);
  const shown = withVerdict.find((a) => a.n === picked) ?? latest;
  const verdict = shown?.verdict ?? null;
  const rows = p.evidence.filter(
    (r) => shown === null || r.attemptN === null || r.attemptN === shown.n,
  );
  const claimed = rows.filter((r) => r.producer === 'worker');
  const [reopening, setReopening] = useState(false);
  const [reason, setReason] = useState('');
  const flags = verdict?.flags ?? [];
  const canReopen = p.goal.status === 'completed' && !p.reopened;

  return (
    <div data-testid="evidence-page" style={{ padding: '16px 32px 0 32px' }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 8 }}>
        <span style={LABEL}>Evidence</span>
        <VerificationBadge level={p.goal.verificationLevel} />
        <span style={{ fontFamily: MONO, ...NUM, fontSize: 12, color: 'var(--text-tertiary)' }}>
          lock {p.lock.payloadSha256.slice(0, 8)}
        </span>
        <Button
          size="small"
          onClick={() => void navigator.clipboard?.writeText(p.lock.payloadSha256)}
        >
          Copy
        </Button>
      </div>
      <div style={{ fontSize: 12, color: 'var(--text-secondary)', marginBottom: 8 }}>
        Tier {p.lock.tier} · approved by {p.lock.approvedBy} via {p.lock.approvedVia} on{' '}
        {new Date(p.lock.approvedAt).toISOString().slice(0, 16).replace('T', ' ')} UTC
      </div>

      {flags
        .filter((f) => BANNERS[f])
        .map((f) => (
          <div
            key={f}
            data-testid={`banner-${f}`}
            style={{
              padding: '8px 12px',
              marginBottom: 8,
              borderRadius: 'var(--radius-md)',
              fontSize: 13,
              color: 'var(--warning)',
              background: 'color-mix(in srgb, var(--warning) 12%, transparent)',
            }}
          >
            {BANNERS[f]}
          </div>
        ))}

      <div
        data-testid="attempts"
        style={{ display: 'flex', gap: 8, flexWrap: 'wrap', marginBottom: 8 }}
      >
        {p.attempts.map((a) => (
          <button
            key={a.id}
            type="button"
            disabled={a.verdict === null}
            onClick={() => setPicked(a.n)}
            style={{
              background: 'none',
              border: 'none',
              padding: 0,
              cursor: a.verdict ? 'pointer' : 'default',
              fontFamily: MONO,
              ...NUM,
              fontSize: 12,
              color: shown?.n === a.n ? 'var(--text-primary)' : 'var(--text-tertiary)',
            }}
          >
            attempt {a.n}
            {a.verdict ? ` · ${Math.round(a.verdict.score * 100)}%` : ''}
          </button>
        ))}
      </div>

      <div style={{ display: 'flex', gap: 16 }}>
        <div style={{ flex: 2, minWidth: 0 }}>
          {(verdict?.perCriterion ?? []).map((c) => (
            <CriterionRow
              key={c.id}
              c={c}
              rows={rows}
              facts={p.facts[c.id] ?? []}
              onOpen={p.onOpen}
            />
          ))}
          {claimed.length > 0 && (
            <div data-testid="claimed-by-agent" style={ROW}>
              <div style={LABEL}>Claimed by the agent</div>
              <div style={{ fontSize: 12, color: 'var(--text-tertiary)', marginBottom: 4 }}>
                Written by the worker. Nothing here counts toward a result.
              </div>
              {claimed.map((r) => (
                <EvidenceLink key={r.id} row={r} onOpen={p.onOpen} />
              ))}
            </div>
          )}
        </div>
        {p.blob && <EvidenceBlobPanel blob={p.blob} onClose={p.onCloseBlob} />}
      </div>

      <div style={{ ...ROW, display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
        {p.reopened && <span style={{ fontSize: 12, color: 'var(--warning)' }}>Reopened</span>}
        {canReopen && !reopening && (
          <Button size="small" danger onClick={() => setReopening(true)}>
            Reopen (not actually done)
          </Button>
        )}
        {canReopen && reopening && (
          <>
            <Input
              data-testid="reopen-reason"
              aria-label="Why this goal was not done"
              size="small"
              maxLength={2048}
              value={reason}
              onChange={(e) => setReason(e.target.value)}
              placeholder="What was not done?"
              style={{ flex: 1, fontSize: 13 }}
            />
            <Button
              size="small"
              danger
              type="primary"
              disabled={p.busy || reason.trim().length === 0}
              onClick={() => p.onReopen(reason.trim())}
            >
              Confirm reopen
            </Button>
            <Button size="small" onClick={() => setReopening(false)}>
              Cancel
            </Button>
          </>
        )}
      </div>
    </div>
  );
}
