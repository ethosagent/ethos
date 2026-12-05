import type { GoalCheckDraftWire, VerifierSpecWire } from '@ethosagent/web-contracts';
import { Button } from 'antd';
import { type CSSProperties, type ReactNode, useState } from 'react';
import { MONO } from '../../features/goals/lib/mono';
import { parseSpecJson } from '../../features/goals/spec-json';

// The approval screen for a goal's drafted checks. Stacked rows, not Card primitives (DESIGN.md
// "Cards earn existence"): a hairline between rows, mono for anything the runner will execute.
// It is presentational; `GoalDetail` supplies the data and the mutations. What each check says comes
// from the server (`describeCheck`, goal-verifier), so the card cannot show less than the CLI does.

export interface CheckApprovalProps {
  draft: GoalCheckDraftWire;
  tier: 'T0' | 'T1' | 'T2';
  /** `weak_spec`, `docker_unavailable`, `already_passing:<checkId>`, `workspace_modified:<n>`. */
  warnings: readonly string[];
  strengths: Readonly<Record<string, 'strong' | 'weak'>>;
  /** `describeCheck` lines per check id, from the server (`goals.checks.get`); rendered as given. */
  facts: Readonly<Record<string, readonly string[]>>;
  /** What makes a check T2, from the server (`goals.checks.get`); the T2 tooltip lists them. */
  t2Triggers: readonly string[];
  busy: boolean;
  onApprove(a: { rev: number; draftSha256: string; acknowledgeWeak: boolean }): void;
  onEdit(spec: VerifierSpecWire): void;
  onReject(a: { runUnverified: boolean; reason: string }): void;
}

const TIER_TITLE: Record<'T0' | 'T1', string> = {
  T0: 'T0: read-only checks in the sandbox',
  T1: 'T1: a check reaches the network or runs a command',
};

function tierTitle(tier: CheckApprovalProps['tier'], t2Triggers: readonly string[]): string {
  if (tier !== 'T2') return TIER_TITLE[tier];
  return `T2: only an operator may approve. A check is T2 for: ${t2Triggers.join('; ')}.`;
}

function warningText(w: string): string {
  if (w === 'docker_unavailable') {
    return 'Docker is not available. Checks that run in a sandbox cannot be verified, so this goal will end in needs review rather than completing on its own.';
  }
  if (w === 'weak_spec') {
    return 'This spec has no strong check. A weak check mostly proves a command exited; acknowledge it below to approve anyway.';
  }
  if (w.startsWith('already_passing:')) {
    return `Check ${w.slice('already_passing:'.length)} already passes before any work is done, so it cannot show the goal was achieved.`;
  }
  if (w.startsWith('workspace_modified:')) {
    return `The workspace was already modified by ${w.slice('workspace_modified:'.length)} attempt(s) before these checks were drafted: locked files and the baseline capture that work, so a check may already pass.`;
  }
  return w;
}

const LABEL: CSSProperties = {
  fontSize: 10,
  fontWeight: 500,
  color: 'var(--text-tertiary)',
  textTransform: 'uppercase',
  letterSpacing: '0.08em',
};

function Chip({ children, tone, testId }: { children: ReactNode; tone: string; testId?: string }) {
  return (
    <span
      data-testid={testId}
      style={{
        display: 'inline-flex',
        alignItems: 'center',
        padding: '1px 8px',
        borderRadius: 'var(--radius-full)',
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

function Row({
  tag,
  title,
  description,
  lines,
  chips,
}: {
  tag: string;
  title: string;
  description: string;
  lines: string[];
  chips: ReactNode;
}) {
  return (
    <div
      data-testid="check-row"
      style={{ padding: '10px 0', borderTop: '1px solid var(--border-subtle)' }}
    >
      <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
        <span style={{ fontFamily: MONO, fontSize: 11, color: 'var(--text-tertiary)' }}>{tag}</span>
        <span style={{ fontFamily: MONO, fontSize: 13, color: 'var(--text-primary)' }}>
          {title}
        </span>
        {chips}
      </div>
      <div style={{ fontSize: 13, color: 'var(--text-secondary)', marginTop: 2 }}>
        {description}
      </div>
      {lines.map((l) => (
        <div
          key={l}
          style={{
            fontFamily: MONO,
            fontSize: 12,
            color: 'var(--text-tertiary)',
            wordBreak: 'break-all',
            whiteSpace: 'pre-wrap',
          }}
        >
          {l}
        </div>
      ))}
    </div>
  );
}

/**
 * Keyed by the draft's hash: a new revision remounts the card, so an acknowledgement ticked, an
 * editor opened or a cancel prompt for one rev never carries over to the next. Pinned by
 * __tests__/check-approval.test.ts "a new revision resets the acknowledgement and the editor".
 */
export function CheckApproval(p: CheckApprovalProps): ReactNode {
  return <CheckApprovalCard key={p.draft.draftSha256} {...p} />;
}

/** Shown in place of the card when an awaiting goal's checks cannot be read or no draft exists. */
export function ChecksUnavailable({ message }: { message: string | null }): ReactNode {
  return (
    <div
      data-testid="checks-unavailable"
      style={{ padding: '16px 32px 0 32px', fontSize: 13, color: 'var(--text-secondary)' }}
    >
      {message
        ? `The drafted checks could not be loaded: ${message}`
        : 'No drafted checks yet. They appear here when the agent proposes them.'}
    </div>
  );
}

function CheckApprovalCard(p: CheckApprovalProps): ReactNode {
  const { draft, warnings } = p;
  const [reason, setReason] = useState('');
  const [confirmCancel, setConfirmCancel] = useState(false);
  const [ack, setAck] = useState(false);
  const [editing, setEditing] = useState(false);
  const [json, setJson] = useState(() => JSON.stringify(draft.spec, null, 2));
  const [editError, setEditError] = useState<string | null>(null);
  const weak = warnings.includes('weak_spec');

  const saveEdit = () => {
    const parsed = parseSpecJson(json);
    if (!parsed.ok) {
      setEditError(parsed.error);
      return;
    }
    setEditError(null);
    p.onEdit(parsed.spec);
    setEditing(false);
  };

  return (
    <div data-testid="check-approval" style={{ padding: '16px 32px 0 32px' }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 8 }}>
        <span style={LABEL}>Checks to approve</span>
        <span title={tierTitle(p.tier, p.t2Triggers)}>
          <Chip testId="check-tier" tone={p.tier === 'T2' ? 'var(--warning)' : 'var(--info)'}>
            {p.tier}
          </Chip>
        </span>
        <span style={{ fontFamily: MONO, fontSize: 12, color: 'var(--text-tertiary)' }}>
          rev {draft.rev} · sha {draft.draftSha256.slice(0, 8)} · drafted by {draft.draftedBy}
        </span>
      </div>

      {warnings.length > 0 && (
        <div data-testid="check-warnings" style={{ marginBottom: 8 }}>
          {warnings.map((w) => (
            <div key={w} style={{ fontSize: 13, color: 'var(--warning)', padding: '2px 0' }}>
              <span aria-hidden="true">! </span>
              {warningText(w)}
            </div>
          ))}
        </div>
      )}

      {editing ? (
        <div style={{ marginBottom: 12 }}>
          <textarea
            value={json}
            onChange={(e) => setJson(e.target.value)}
            spellCheck={false}
            rows={18}
            style={{
              width: '100%',
              fontFamily: MONO,
              fontSize: 12,
              background: 'var(--bg-secondary)',
              color: 'var(--text-primary)',
              border: '1px solid var(--border-subtle)',
              borderRadius: 'var(--radius-sm)',
              padding: 8,
            }}
          />
          {editError && (
            <div data-testid="check-edit-error" style={{ color: 'var(--error)', fontSize: 12 }}>
              {editError}
            </div>
          )}
          <div style={{ display: 'flex', gap: 8, marginTop: 8 }}>
            <Button size="small" type="primary" disabled={p.busy} onClick={saveEdit}>
              Save as new revision
            </Button>
            <Button size="small" onClick={() => setEditing(false)}>
              Discard
            </Button>
          </div>
        </div>
      ) : (
        <>
          {draft.spec.checks.map((c, i) => {
            const strength = p.strengths[c.id] ?? 'weak';
            return (
              <Row
                key={c.id}
                tag={String(i + 1)}
                title={c.id}
                description={c.description}
                lines={[...(p.facts[c.id] ?? [])]}
                chips={
                  <>
                    <Chip tone="var(--text-secondary)">{c.kind}</Chip>
                    <Chip
                      testId="check-strength"
                      tone={strength === 'strong' ? 'var(--success)' : 'var(--warning)'}
                    >
                      {strength}
                    </Chip>
                    {c.baseline && c.baseline !== 'any' && (
                      <Chip tone="var(--text-secondary)">{c.baseline}</Chip>
                    )}
                  </>
                }
              />
            );
          })}
          {draft.spec.rubric.map((r) => (
            <Row
              key={r.id}
              tag="R"
              title={r.id}
              description={r.description}
              lines={[`weight ${r.weight}   evidence: ${r.evidence.join(', ') || 'none'}`]}
              chips={<Chip tone="var(--text-secondary)">rubric</Chip>}
            />
          ))}
          <div
            style={{
              fontFamily: MONO,
              fontSize: 12,
              color: 'var(--text-tertiary)',
              padding: '8px 0',
              borderTop: '1px solid var(--border-subtle)',
            }}
          >
            pass threshold {draft.spec.threshold}
          </div>
        </>
      )}

      {weak && !editing && (
        <label style={{ display: 'flex', gap: 8, alignItems: 'center', fontSize: 13 }}>
          <input type="checkbox" checked={ack} onChange={(e) => setAck(e.target.checked)} />
          <span style={{ color: 'var(--text-secondary)' }}>
            I understand this spec has no strong check
          </span>
        </label>
      )}

      {!editing && (
        <input
          data-testid="reject-reason"
          aria-label="Reason for rejecting the checks"
          type="text"
          value={reason}
          onChange={(e) => setReason(e.target.value)}
          placeholder="Reason for rejecting (optional)"
          style={{
            width: '100%',
            marginTop: 8,
            fontSize: 13,
            padding: '4px 8px',
            background: 'var(--bg-secondary)',
            color: 'var(--text-primary)',
            border: '1px solid var(--border-subtle)',
            borderRadius: 'var(--radius-sm)',
          }}
        />
      )}

      {!editing && (
        <div style={{ display: 'flex', gap: 8, padding: '12px 0', flexWrap: 'wrap' }}>
          <Button
            size="small"
            type="primary"
            disabled={p.busy || (weak && !ack)}
            onClick={() =>
              p.onApprove({
                rev: draft.rev,
                draftSha256: draft.draftSha256,
                acknowledgeWeak: weak && ack,
              })
            }
          >
            Approve
          </Button>
          <Button size="small" disabled={p.busy} onClick={() => setEditing(true)}>
            Edit JSON
          </Button>
          <Button
            size="small"
            disabled={p.busy}
            onClick={() => p.onReject({ runUnverified: true, reason })}
          >
            Run unverified
          </Button>
          {confirmCancel ? (
            <>
              <Button
                size="small"
                danger
                type="primary"
                disabled={p.busy}
                onClick={() => p.onReject({ runUnverified: false, reason })}
              >
                Yes, cancel goal
              </Button>
              <Button size="small" onClick={() => setConfirmCancel(false)}>
                Keep goal
              </Button>
            </>
          ) : (
            <Button size="small" danger disabled={p.busy} onClick={() => setConfirmCancel(true)}>
              Cancel goal
            </Button>
          )}
        </div>
      )}
    </div>
  );
}
