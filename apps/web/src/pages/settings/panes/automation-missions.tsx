// Settings → Automation → Missions (plan missions Task 1.9): the constitution `missions` block, the
// kill switch and the operator ceilings. Every key has one control, marked
// `data-mission-settings-key="<key>"`, checked against `MISSIONS_SETTINGS_FIELD_KEYS` by
// `missions-parity.test.ts`. The CLI counterpart is `ethos missions settings`.
//
// Saves through `rpc.missions.settingsSave` (the web-api MissionsService, which calls the one
// writer of the block), so it does not ride the page Save bar and says so with `SelfSaveMarker`.
// Owner only: `missions.*` is outside SCOPE_MAP and refuses a non-owner session with 403; the
// section hides itself when that refusal comes back (pinned by `missions-settings-section.test.ts`).

import type { MissionsSettings, MissionsSettingsSaveBlock } from '@ethosagent/web-contracts';
import { useQueryClient } from '@tanstack/react-query';
import { App as AntApp, Button, InputNumber, Select, Switch, Typography } from 'antd';
import { useEffect, useState } from 'react';
import { missionsKeys } from '../../../features/missions/api/keys';
import { useMissionsSettingsSave } from '../../../features/missions/api/mutations';
import { useMissionsSettings } from '../../../features/missions/api/queries';
import {
  errorReason,
  isConflictError,
  MISSIONS_OFF_TEXT,
  SETTINGS_RELOAD_TEXT,
} from '../../../features/missions/conflict';
import { SectionHeading } from '../components/section-heading';
import { SelfSaveMarker } from '../components/self-save-marker';
import { SettingRow } from '../components/setting-row';

type Level = NonNullable<MissionsSettings['maxLevel']>;

interface Draft {
  enabled: boolean;
  allowYolo: boolean;
  maxUsdPerDay: number | null;
  maxConcurrent: number | null;
  maxLevel: Level | null;
}

/** Missions are off until the owner turns them on; an unset ceiling is no ceiling. */
function toDraft(s: MissionsSettings): Draft {
  return {
    enabled: s.enabled ?? false,
    allowYolo: s.allowYolo ?? false,
    maxUsdPerDay: s.maxUsdPerDay ?? null,
    maxConcurrent: s.maxConcurrent ?? null,
    maxLevel: s.maxLevel ?? null,
  };
}

/** The save body: every key is sent, a missing ceiling as `null` (the server drops it). */
function toBlock(d: Draft): MissionsSettingsSaveBlock {
  return { ...d };
}

/** True when the server refused the caller (not the owner): the section then renders nothing. */
export function isNonOwnerError(err: unknown): boolean {
  if (!err || typeof err !== 'object' || !('code' in err)) return false;
  const code: unknown = Reflect.get(err, 'code');
  return code === 'FORBIDDEN' || code === 'UNAUTHORIZED';
}

export function MissionsSection() {
  const query = useMissionsSettings();
  const save = useMissionsSettingsSave();
  const qc = useQueryClient();
  const [stale, setStale] = useState(false);
  const { notification } = AntApp.useApp();
  const [draft, setDraft] = useState<Draft | null>(null);
  const data = query.data;
  useEffect(() => {
    if (data) setDraft(toDraft(data.settings));
  }, [data]);

  if (isNonOwnerError(query.error)) return null;
  // Nothing until the answer arrives, so an owner never sees the section flash in and out.
  if (!data) return null;

  const sha = data.sha256;
  const d = draft ?? toDraft(data.settings);
  const patch = (next: Partial<Draft>) => setDraft({ ...d, ...next });
  const dirty = JSON.stringify(d) !== JSON.stringify(toDraft(data.settings));

  function onSave() {
    setStale(false);
    // `data.sha256` is the block as this page read it: a CLI or other-tab change since is a 409.
    save.mutate(
      { settings: toBlock(d), expectedSha256: sha },
      {
        onSuccess: () =>
          notification?.success({
            message: 'Mission limits saved',
            description: 'A running host reads them on its next tick.',
            placement: 'topRight',
          }),
        onError: (err) => {
          if (isConflictError(err)) setStale(true);
          else {
            notification?.error({
              message: 'Save failed',
              description:
                errorReason(err) === 'missions_disabled' ? MISSIONS_OFF_TEXT : err.message,
            });
          }
        },
      },
    );
  }

  return (
    <>
      <SectionHeading id="missions">missions</SectionHeading>
      <Typography.Paragraph type="secondary" style={{ marginTop: 0 }} data-mission-verb="settings">
        Limits apply on the next tick. They cap every mission; a mission's own charter cannot go
        past them.
      </Typography.Paragraph>

      <div data-mission-settings-key="enabled">
        <SettingRow
          label="Missions enabled"
          help="The kill switch. Off, no mission runs and nothing new starts."
        >
          <Switch
            checked={d.enabled}
            onChange={(v) => patch({ enabled: v })}
            aria-label="Missions enabled"
          />
        </SettingRow>
      </div>
      <div data-mission-settings-key="allowYolo">
        <SettingRow
          label="Let missions decide without asking"
          help="Off, every mission asks you before it acts. A charter in the decides-on-its-own mode is refused."
        >
          <Switch
            checked={d.allowYolo}
            onChange={(v) => patch({ allowYolo: v })}
            aria-label="Let missions decide without asking"
          />
        </SettingRow>
      </div>
      <div data-mission-settings-key="maxUsdPerDay">
        <SettingRow
          label="Daily spend, per mission (USD)"
          help="Each mission is checked against this on its own. Empty means no ceiling."
        >
          <InputNumber
            min={0}
            step={0.5}
            value={d.maxUsdPerDay}
            onChange={(v) => patch({ maxUsdPerDay: v })}
            aria-label="Daily spend, per mission (USD)"
          />
        </SettingRow>
      </div>
      <div data-mission-settings-key="maxConcurrent">
        <SettingRow
          label="Missions running at once"
          help="Checked when a mission starts or resumes. Empty means no ceiling."
        >
          <InputNumber
            min={0}
            precision={0}
            value={d.maxConcurrent}
            onChange={(v) => patch({ maxConcurrent: v })}
            aria-label="Missions running at once"
          />
        </SettingRow>
      </div>
      <div data-mission-settings-key="maxLevel">
        <SettingRow
          label="Highest level a mission may have"
          help="A charter above this is refused. Empty means no ceiling."
        >
          <Select<Level>
            allowClear
            style={{ minWidth: 280 }}
            value={d.maxLevel ?? undefined}
            onChange={(v) => patch({ maxLevel: v ?? null })}
            options={data.levels.map((l) => ({ value: l.level, label: `${l.label}. ${l.means}` }))}
            aria-label="Highest level a mission may have"
          />
        </SettingRow>
      </div>

      <div style={{ display: 'flex', alignItems: 'center', gap: 12, marginTop: 12 }}>
        <Button type="primary" disabled={!dirty} loading={save.isPending} onClick={onSave}>
          Save mission limits
        </Button>
        <SelfSaveMarker />
      </div>
      {stale ? (
        <div role="alert" data-mission-settings-conflict style={{ marginTop: 8 }}>
          <Typography.Text type="danger">{SETTINGS_RELOAD_TEXT}</Typography.Text>{' '}
          <Button
            size="small"
            onClick={() => {
              setStale(false);
              void qc.invalidateQueries({ queryKey: missionsKeys.settings() });
            }}
          >
            Reload limits
          </Button>
        </div>
      ) : null}
    </>
  );
}
