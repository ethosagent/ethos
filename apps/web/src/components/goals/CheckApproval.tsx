import {
  type GoalCheckDraftWire,
  VerifierSpecSchema,
  type VerifierSpecWire,
} from '@ethosagent/web-contracts';
import { Button } from 'antd';
import { type CSSProperties, type ReactNode, useState } from 'react';

// The approval screen for a goal's drafted checks. Stacked rows, not Card primitives (DESIGN.md
// "Cards earn existence"): a hairline between rows, mono for anything the runner will execute.
// It is presentational; `GoalDetail` supplies the data and the mutations.

type ExecutableCheckWire = VerifierSpecWire['checks'][number];
type MatcherWire = Extract<ExecutableCheckWire, { kind: 'sql' }>['expect'];

export interface CheckApprovalProps {
  draft: GoalCheckDraftWire;
  tier: 'T0' | 'T1' | 'T2';
  /** `weak_spec`, `docker_unavailable`, `already_passing:<checkId>`. */
  warnings: readonly string[];
  strengths: Readonly<Record<string, 'strong' | 'weak'>>;
  busy: boolean;
  onApprove(a: { rev: number; draftSha256: string; acknowledgeWeak: boolean }): void;
  onEdit(spec: VerifierSpecWire): void;
  onReject(a: { runUnverified: boolean }): void;
}

const MONO = "'Geist Mono', monospace";

const TIER_TITLE: Record<CheckApprovalProps['tier'], string> = {
  T0: 'T0: read-only checks in the sandbox',
  T1: 'T1: a check reaches the network or runs a command',
  T2: 'T2: a check reads private data (SQL or private network); only an operator may approve',
};

export function describeMatcher(m: MatcherWire): string {
  switch (m.op) {
    case 'equals':
      return `equals ${JSON.stringify(m.value)}${m.trim ? ' (trimmed)' : ''}`;
    case 'contains':
      return `contains ${JSON.stringify(m.value)}`;
    case 'not_contains':
      return `does not contain ${JSON.stringify(m.value)}`;
    case 'regex':
      return `matches /${m.pattern}/${m.flags ?? ''}`;
    case 'json_equals':
      return `${m.path} == ${JSON.stringify(m.value)}`;
    case 'number':
      return `number${m.path ? ` at ${m.path}` : ''} ${m.cmp} ${m.value}`;
  }
}

/** The exact thing the runner will execute or call, one line per fact. */
export function checkLines(c: ExecutableCheckWire): string[] {
  switch (c.kind) {
    case 'test':
      return [
        c.run,
        `locks: ${c.lockFiles.join(', ') || 'none'}   report: ${c.report}`,
        ...(c.requiredTests?.length ? [`requires: ${c.requiredTests.join(', ')}`] : []),
      ];
    case 'command': {
      const facts = [
        `exit ${c.expectExit ?? 0}`,
        ...(c.stdout ? [`stdout ${describeMatcher(c.stdout)}`] : []),
        ...(c.stderr ? [`stderr ${describeMatcher(c.stderr)}`] : []),
        ...(c.network === 'egress' ? ['network: egress'] : []),
        ...(c.workspace === 'readonly' ? ['workspace: readonly'] : []),
      ];
      return [c.run, facts.join('   ')];
    }
    case 'http':
      return [
        `${c.method} ${c.url}`,
        `expect status ${[c.expectStatus].flat().join(' or ')}${
          c.body_match ? `   body ${describeMatcher(c.body_match)}` : ''
        }${c.allowPrivateNetwork ? '   private network allowed' : ''}`,
      ];
    case 'sql':
      return [`${c.driver}  ${c.query}`, `expect: ${describeMatcher(c.expect)}   dsn: ${c.dsn}`];
    case 'file':
      return [
        `${c.path} ${c.exists ? 'exists' : 'does not exist'}`,
        ...(c.content ? [`content ${describeMatcher(c.content)}`] : []),
      ];
  }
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
        borderRadius: 9999,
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

export function CheckApproval(p: CheckApprovalProps): ReactNode {
  const { draft, warnings } = p;
  const [ack, setAck] = useState(false);
  const [editing, setEditing] = useState(false);
  const [json, setJson] = useState(() => JSON.stringify(draft.spec, null, 2));
  const [editError, setEditError] = useState<string | null>(null);
  const weak = warnings.includes('weak_spec');

  const saveEdit = () => {
    let raw: unknown;
    try {
      raw = JSON.parse(json);
    } catch (err) {
      setEditError(`Not valid JSON: ${err instanceof Error ? err.message : String(err)}`);
      return;
    }
    const parsed = VerifierSpecSchema.safeParse(raw);
    if (!parsed.success) {
      const first = parsed.error.issues[0];
      setEditError(`Not a valid spec: ${first?.path.join('.') || '(spec)'}: ${first?.message}`);
      return;
    }
    setEditError(null);
    p.onEdit(parsed.data);
    setEditing(false);
  };

  return (
    <div data-testid="check-approval" style={{ padding: '16px 32px 0 32px' }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 8 }}>
        <span style={LABEL}>Checks to approve</span>
        <span title={TIER_TITLE[p.tier]}>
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
              borderRadius: 4,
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
                lines={checkLines(c)}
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
                    {c.timeoutSec !== undefined && (
                      <span
                        style={{ fontFamily: MONO, fontSize: 11, color: 'var(--text-tertiary)' }}
                      >
                        {c.timeoutSec}s
                      </span>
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
            onClick={() => p.onReject({ runUnverified: true })}
          >
            Run unverified
          </Button>
          <Button
            size="small"
            danger
            disabled={p.busy}
            onClick={() => p.onReject({ runUnverified: false })}
          >
            Cancel goal
          </Button>
        </div>
      )}
    </div>
  );
}
