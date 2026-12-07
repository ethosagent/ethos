import { useState } from 'react';
import { useCharterSave, usePreflight } from '../../features/missions/api/mutations';
import { buildCharterYaml, type CharterDraft } from '../../features/missions/charter-form';
import {
  CHARTER_RELOAD_TEXT,
  isConflictError,
  missionErrorText,
} from '../../features/missions/conflict';
import { CHARTER_CONTROLS, type CharterControl } from '../../features/missions/controls';
import { levelOption } from '../../features/missions/levels';
import { widenRefusalDiff } from '../../features/missions/widen';
import { PreflightRows } from './PreflightRows';

export interface CharterChoices {
  levels: Array<{ level: number; label: string; means: string }>;
  /** The release ceiling from the server; a level above it is listed but not selectable. */
  maxAvailableLevel?: number | undefined;
  modes: Array<{ mode: string; label: string; means: string }>;
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : 'Something went wrong.';
}

function Field(props: {
  control: CharterControl;
  value: string;
  locked: boolean;
  choices: CharterChoices;
  onChange: (value: string) => void;
}) {
  const { control, value, locked, choices, onChange } = props;
  const common = {
    'aria-label': control.label,
    disabled: locked,
    value,
    onChange: (e: { target: { value: string } }) => onChange(e.target.value),
  };
  if (control.kind === 'level') {
    return (
      <select {...common}>
        {choices.levels.map((l) => {
          const o = levelOption(l, choices.maxAvailableLevel);
          return (
            <option key={l.level} value={String(l.level)} disabled={!o.available}>
              {o.label}
            </option>
          );
        })}
      </select>
    );
  }
  if (control.kind === 'mode') {
    return (
      <select {...common}>
        {choices.modes.map((m) => (
          <option key={m.mode} value={m.mode}>
            {m.label}. {m.means}
          </option>
        ))}
      </select>
    );
  }
  if (control.kind === 'json') return <textarea rows={2} spellCheck={false} {...common} />;
  return <input type={control.kind === 'number' ? 'number' : 'text'} {...common} />;
}

/**
 * The charter as controls, one per key (`MISSION_CHARTER_FIELD_KEYS`). "Check setup" runs the same
 * checks as `ethos missions preflight` and saves nothing; "Save charter" is `missions.charterSave`.
 * `lockedId` pins the id of an existing mission (a charter cannot be renamed).
 */
export function CharterEditor(props: {
  initial: CharterDraft;
  choices: CharterChoices;
  lockedId?: string;
  /** The personality the owner started from: shown filled and not editable (create from a personality's page). */
  lockedPersonality?: string;
  /**
   * `charterFileSha256` from `missions.get`, for an existing mission: sent as `expectedCharterSha256`
   * so a save over a file changed since this page loaded is 409 and shows the reload message.
   * Absent for a new mission (nothing to compare).
   */
  expectedFileSha256?: string | null;
}) {
  const [draft, setDraft] = useState<CharterDraft>(props.initial);
  const [formError, setFormError] = useState<string | null>(null);
  // The yaml a widening refusal was for: "Confirm and save" sends exactly this, with confirmWiden.
  const [pending, setPending] = useState<{ id: string; yaml: string } | null>(null);
  const check = usePreflight();
  const save = useCharterSave();

  const built = () => {
    const out = buildCharterYaml(draft);
    setFormError(out.ok ? null : out.error);
    return out.ok ? out.yaml : null;
  };
  const onCheck = () => {
    const yaml = built();
    if (yaml !== null) check.mutate(yaml);
  };
  const onSave = () => {
    const yaml = built();
    if (yaml === null) return;
    const id = (props.lockedId ?? draft.id ?? '').trim();
    setPending({ id, yaml });
    send(id, yaml, false);
  };
  const send = (id: string, yaml: string, confirmWiden: boolean) =>
    save.mutate({
      id,
      yaml,
      ...(confirmWiden ? { confirmWiden: true } : {}),
      ...(props.lockedId !== undefined && props.expectedFileSha256
        ? { expectedCharterSha256: props.expectedFileSha256 }
        : {}),
    });
  const diff = widenRefusalDiff(save.error);

  return (
    <div className="mission-editor" data-testid="charter-editor">
      {CHARTER_CONTROLS.map((control) => (
        <div key={control.key} className="mission-field" data-mission-key={control.key}>
          <span className="mission-field-label">{control.label}</span>
          <Field
            control={control}
            value={draft[control.key] ?? ''}
            locked={
              (control.key === 'id' && props.lockedId !== undefined) ||
              (control.key === 'personality' && props.lockedPersonality !== undefined)
            }
            choices={props.choices}
            onChange={(value) => setDraft({ ...draft, [control.key]: value })}
          />
          <span className="mission-muted">{control.help}</span>
        </div>
      ))}
      {formError ? (
        <div role="alert" className="mission-error">
          {formError}
        </div>
      ) : null}
      <div className="mission-actions">
        <button
          type="button"
          data-mission-verb="preflight"
          disabled={check.isPending}
          onClick={onCheck}
        >
          Check setup
        </button>
        <button
          type="button"
          data-mission-verb="save"
          data-mission-action="save-charter"
          disabled={save.isPending}
          onClick={onSave}
        >
          Save charter
        </button>
      </div>
      {check.error ? (
        <div role="alert" className="mission-error">
          {errorText(check.error)}
        </div>
      ) : null}
      {check.data ? <PreflightRows checks={check.data.checks} ok={check.data.ok} /> : null}
      {diff !== null && pending !== null ? (
        <div className="mission-diff" data-mission-widen-diff role="alert">
          <div className="mission-row-title">This gives it more room. Check the change.</div>
          {diff.rows.map((r) => (
            <div key={r.label} className="mission-row" data-diff-row={r.label}>
              <span className="mission-row-title">{r.label}</span>
              <span className="mission-muted">
                {r.before} to {r.after}
              </span>
            </div>
          ))}
          {diff.stillAsks.length > 0 ? (
            <div className="mission-muted" data-diff-still-asks>
              Still asks you first: {diff.stillAsks.join(', ')}.
            </div>
          ) : null}
          <button
            type="button"
            className="mission-primary"
            data-mission-action="confirm-widen"
            disabled={save.isPending}
            onClick={() => send(pending.id, pending.yaml, true)}
          >
            Confirm and save
          </button>
        </div>
      ) : null}
      {save.error && diff === null ? (
        <div
          role="alert"
          className="mission-error"
          data-mission-conflict={isConflictError(save.error)}
        >
          {missionErrorText(save.error, CHARTER_RELOAD_TEXT)}
        </div>
      ) : null}
      {save.data ? (
        <div className="mission-muted" data-mission-saved={save.data.mission.id}>
          Saved {save.data.mission.title}.
        </div>
      ) : null}
    </div>
  );
}
