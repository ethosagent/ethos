import { revealHiddenChars } from '@ethosagent/surface-kit';
import { APPROVAL_NOTE_MAX_CHARS } from '@ethosagent/types';
import type { ApprovalRequest, ApprovalScope } from '@ethosagent/web-contracts';
import { Button } from 'antd';
import { useEffect, useRef, useState } from 'react';
import { useFocusTrap } from '../../hooks/useFocusTrap';
import { getClientId } from '../../lib/clientId';
import { rpc } from '../../rpc';

// Approval modal anchored to the personality bar — DESIGN.md "approval
// modal anchored to the personality bar (top-right of chat), slide-down
// 180ms". NOT a centered Antd Modal: the agent itself is asking
// permission, so the panel slides DOWN from where the agent's face lives.
//
// The modal owns three pieces of UX:
//   1. Render the pending tool: name + reason + args preview.
//   2. Scope choice (stacked radios — DESIGN.md anti-slop rule, no card
//      grids inside the modal either): once / exact-args / any-args. An
//      always-ask tool (`request.alwaysAsk`) cannot be allowlisted — the
//      server refuses both "forever" scopes for it — so it gets once /
//      lease-1h instead: the widest answer it can have is one hour. A
//      hardline command (`request.hardline`) gets once only: the server
//      stores nothing for one whatever scope is sent (`ApprovalsService.approve`).
//   3. Allow / Deny buttons that fire the matching RPC, plus "Deny and
//      redirect…": a note (what to do instead) sent as the deny `reason`.
//      The server sanitizes and frames it (`tools.deny` in apps/web-api).
//      Args and reason render through `revealHiddenChars` so a bidi or
//      zero-width character shows as ⟨U+XXXX⟩ with a warning. The reducer
//      drops the request from `pendingApprovals` on the SSE
//      `approval.resolved` event so the modal closes naturally; we
//      don't manage open/closed state locally.

type ScopeOption = { value: ApprovalScope; label: string; hint: string };

const ONCE_OPTION: ScopeOption = {
  value: 'once',
  label: 'Just this command',
  hint: 'Allow this single invocation, ask again next time.',
};

const SCOPE_OPTIONS: ScopeOption[] = [
  ONCE_OPTION,
  {
    value: 'exact-args',
    label: 'This exact command',
    hint: 'Allow this tool with these exact arguments forever.',
  },
  {
    value: 'any-args',
    label: 'Any args for this tool',
    hint: 'Allow every future invocation of this tool, regardless of args.',
  },
];

const ALWAYS_ASK_SCOPE_OPTIONS: ScopeOption[] = [
  ONCE_OPTION,
  {
    value: 'lease-1h',
    label: 'Allow for 1 hour',
    hint: 'Allow this tool in this chat, with any arguments, for the next hour. Revoke it in Settings → Security & access.',
  },
];

function scopeOptions(request: ApprovalRequest): ScopeOption[] {
  if (request.hardline) return [ONCE_OPTION];
  return request.alwaysAsk ? ALWAYS_ASK_SCOPE_OPTIONS : SCOPE_OPTIONS;
}

export interface ApprovalModalProps {
  request: ApprovalRequest;
}

export function ApprovalModal({ request }: ApprovalModalProps) {
  const [scope, setScope] = useState<ApprovalScope>('once');
  const [submitting, setSubmitting] = useState<'allow' | 'deny' | null>(null);
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [mode, setMode] = useState<'decide' | 'redirect'>('decide');
  const [note, setNote] = useState('');
  const noteRef = useRef<HTMLTextAreaElement>(null);
  // W5 — an alertdialog owns focus: first control on open (the `once` radio),
  // back to wherever the user was when `approval.resolved` unmounts it.
  const panelRef = useRef<HTMLDivElement>(null);
  useFocusTrap(panelRef);

  useEffect(() => {
    if (mode === 'redirect') noteRef.current?.focus();
  }, [mode]);

  const handle = async (decision: 'allow' | 'deny', reason?: string) => {
    setSubmitting(decision);
    setSubmitError(null);
    try {
      if (decision === 'allow') {
        await rpc.tools.approve({
          approvalId: request.approvalId,
          clientId: getClientId(),
          scope,
        });
      } else {
        await rpc.tools.deny({
          approvalId: request.approvalId,
          clientId: getClientId(),
          ...(reason ? { reason } : {}),
        });
      }
      // The SSE `approval.resolved` event drops this request from
      // `pendingApprovals`, which causes the parent to unmount the
      // modal. We don't need to manage local close state.
    } catch (err) {
      setSubmitting(null);
      const message = err instanceof Error ? err.message : String(err);
      setSubmitError(message);
    }
  };

  // `apply_remedy` (plan actionable-failures §4.8): titled "Fix", with the server-derived summary and
  // the exact command in place of the raw args (`{ id }` tells a human nothing).
  const fix = request.toolName === 'apply_remedy' ? request.fix : undefined;
  const args = revealHiddenChars(fix ? fix.command : formatArgs(request.args));
  const reasonText = fix
    ? revealHiddenChars(fix.summary)
    : request.reason
      ? revealHiddenChars(request.reason)
      : null;
  const hidden = args.hidden + (reasonText?.hidden ?? 0);

  return (
    <div
      ref={panelRef}
      className="approval-modal"
      role="alertdialog"
      aria-modal="true"
      aria-labelledby="approval-modal-title"
      tabIndex={-1}
    >
      <header className="approval-modal-header">
        <span className="approval-modal-icon" aria-hidden="true">
          ?
        </span>
        <h2 id="approval-modal-title" className="approval-modal-title">
          {fix ? (
            'Fix'
          ) : (
            <>
              <code>{request.toolName}</code> wants to run
            </>
          )}
        </h2>
      </header>

      {reasonText ? <p className="approval-modal-reason">{reasonText.text}</p> : null}

      <pre className="approval-modal-args">{args.text}</pre>

      {hidden > 0 ? (
        <p className="approval-modal-hidden" role="note">
          {hidden} hidden character(s) shown as ⟨U+…⟩ — what runs may differ from what you read.
        </p>
      ) : null}

      {mode === 'redirect' ? (
        <textarea
          ref={noteRef}
          className="approval-modal-note"
          aria-label="What should it do instead?"
          placeholder="What should it do instead?"
          maxLength={APPROVAL_NOTE_MAX_CHARS}
          rows={3}
          value={note}
          disabled={submitting !== null}
          onChange={(e) => setNote(e.target.value)}
        />
      ) : (
        <fieldset className="approval-modal-scope">
          <legend className="approval-modal-scope-legend">Scope</legend>
          {scopeOptions(request).map((opt) => (
            <label key={opt.value} className="approval-modal-scope-option">
              <input
                type="radio"
                name="scope"
                value={opt.value}
                checked={scope === opt.value}
                onChange={() => setScope(opt.value)}
                disabled={submitting !== null}
              />
              <span className="approval-modal-scope-label">{opt.label}</span>
              <span className="approval-modal-scope-hint">{opt.hint}</span>
            </label>
          ))}
        </fieldset>
      )}

      {submitError ? (
        <div className="approval-modal-error" role="alert">
          {submitError}
        </div>
      ) : null}

      <div className="approval-modal-actions">
        {mode === 'redirect' ? (
          <>
            <Button
              type="primary"
              loading={submitting === 'deny'}
              disabled={submitting !== null || note.trim() === ''}
              onClick={() => void handle('deny', note.trim())}
            >
              Deny with note
            </Button>
            <Button disabled={submitting !== null} onClick={() => setMode('decide')}>
              Back
            </Button>
          </>
        ) : (
          <>
            <Button
              type="primary"
              loading={submitting === 'allow'}
              disabled={submitting !== null}
              onClick={() => void handle('allow')}
            >
              Allow
            </Button>
            <Button
              loading={submitting === 'deny'}
              disabled={submitting !== null}
              onClick={() => void handle('deny')}
            >
              Deny
            </Button>
            <Button disabled={submitting !== null} onClick={() => setMode('redirect')}>
              Deny and redirect…
            </Button>
          </>
        )}
      </div>
    </div>
  );
}

function formatArgs(args: unknown): string {
  if (args === null || args === undefined) return '';
  if (typeof args === 'string') return args;
  try {
    return JSON.stringify(args, null, 2);
  } catch {
    return String(args);
  }
}
