// Settings -> Execution -> Goal verification (verifier-first goals Task F4): one control per
// `goals.verifier.*` key except `goals.verifier.personalities`, which is the personality editor's Execution-tab
// switch. Ordinary page-Save rows (`config.get` / `config.update` carry the `goalVerifier` block, so
// `lib/verifier-form.ts` shapes the form and the patch). Above them, read-only status from
// `goals.verifierStatus` (Docker, the disk-cap note, the judge panel and its warnings); below, the web twin of
// `ethos goals evidence prune` (dry-run preview, then confirm).

import type { GoalEvidencePruneOutput } from '@ethosagent/web-contracts';
import { Alert, Button, Form, Input, InputNumber, Popconfirm, Select, Typography } from 'antd';
import { useState } from 'react';
import { useConfig } from '../../../features/config/api/queries';
import { usePruneEvidence, useVerifierStatus } from '../../../features/goals/api/verifier';
import { SectionHeading } from '../components/section-heading';
import { SelfSaveMarker } from '../components/self-save-marker';
import { SettingRow } from '../components/setting-row';
import {
  afterPrune,
  imageRefError,
  keyValueLinesError,
  pruneAgeError,
  pruneControls,
  prunePreviewLines,
  pruneState,
  usdError,
  VERIFIER_RESTART_NOTICE,
  verifierRiskWarnings,
} from '../lib/verifier-form';

const MONO = { fontFamily: 'Geist Mono, monospace' } as const;
const WIDE = { width: '100%' } as const;
const NONE = { marginBottom: 0 } as const;

type Group = 'images' | 'families' | 'channelApprovers';
const lineRule = (group: Group) => ({
  validator: (_: unknown, value: string | undefined) => {
    const why = keyValueLinesError(group, value ?? '');
    return why === null ? Promise.resolve() : Promise.reject(new Error(why));
  },
});
const usdRule = {
  validator: (_: unknown, value: number | null | undefined) => {
    const why = usdError(value);
    return why === null ? Promise.resolve() : Promise.reject(new Error(why));
  },
};
const imageRule = {
  validator: (_: unknown, value: string | undefined) => {
    const why = imageRefError(value ?? '');
    return why === null ? Promise.resolve() : Promise.reject(new Error(why));
  },
};

/** Read-only: what wiring composed, as `goals.verifierStatus` reports it. Nothing here is a setting. */
function VerifierStatus() {
  const { data, isError, isLoading } = useVerifierStatus();
  if (isLoading)
    return <Typography.Text type="secondary">Reading verifier status…</Typography.Text>;
  if (isError || !data) {
    return (
      <Typography.Paragraph type="secondary">
        Verifier status is not available on this server (no goal store).
      </Typography.Paragraph>
    );
  }
  const docker =
    data.docker === null ? 'not probed' : data.docker ? '✓ reachable' : '✗ not reachable';
  return (
    <div className="settings-execution-help" data-testid="verifier-status">
      <div>
        <strong>In force:</strong>{' '}
        {data.composed
          ? `${data.mode ?? 'off'}${data.finishOnly ? ' (finish-only: goals with locked checks still verify)' : ''}`
          : 'not composed (mode off and no locked goal is waiting)'}
      </div>
      <div>
        <strong>Docker:</strong> {docker}
      </div>
      <div>
        <strong>Scope:</strong> the main loop's verifier. A team loop's coordinator may run a worker
        of another model family.
      </div>
      <div>
        <strong>Disk cap:</strong>{' '}
        {data.diskCapNote ?? (data.composed ? 'no warning from the daemon' : 'not checked')}
      </div>
      <div>
        <strong>Judge panel:</strong>{' '}
        {data.judge.slots.length === 0
          ? 'none composed'
          : data.judge.slots.map((s) => `${s.role} ${s.alias} (${s.family})`).join(', ')}
        {data.judge.sameFamily ? `; same-family judging: ${data.judge.sameFamily}` : ''}
      </div>
      {data.judge.warnings.map((w) => (
        <Alert key={w.code} type="warning" showIcon style={{ marginTop: 8 }} message={w.message} />
      ))}
    </div>
  );
}

/** `ethos goals evidence prune` for the web: terminal goals only, a dry-run preview before the real run. */
export function EvidencePrune() {
  const cfg = useConfig();
  const prune = usePruneEvidence();
  const [days, setDays] = useState<number | null>(null);
  const [preview, setPreview] = useState<GoalEvidencePruneOutput | null>(null);
  const [result, setResult] = useState<GoalEvidencePruneOutput | null>(null);
  const retention = cfg.data?.goalVerifier.evidenceRetentionDays ?? null;
  const age = days ?? retention;
  const state = pruneState({
    days: age,
    preview: preview ? { days: preview.olderThanDays } : null,
  });
  const controls = pruneControls(state, prune.isPending);
  const ageError = pruneAgeError(age);
  const run = (dryRun: boolean) => {
    if (age === null) return;
    prune.mutate(
      { olderThanDays: age, dryRun },
      {
        onSuccess: (out) => {
          const next = afterPrune(dryRun, out);
          setPreview(next.preview);
          setResult(next.result);
        },
      },
    );
  };
  const shown = preview ?? result;
  return (
    <SettingRow
      label="Prune evidence"
      help="Purge the stored evidence bytes of finished goals (completed, exhausted, failed, cancelled) older than this many days. Rows, hashes and verdicts stay; lock payloads and baselines are never pruned. Preview first: nothing changes until you confirm."
    >
      <div style={{ display: 'grid', gap: 8 }}>
        <InputNumber
          aria-label="Prune evidence older than (days)"
          min={1}
          max={36_500}
          precision={0}
          value={age}
          onChange={(v) => setDays(v)}
          addonAfter="days"
          style={WIDE}
        />
        <div style={{ display: 'flex', gap: 8 }}>
          <Button
            disabled={controls.previewDisabled}
            loading={prune.isPending && prune.variables?.dryRun === true}
            onClick={() => run(true)}
          >
            Preview
          </Button>
          <Popconfirm
            title="Purge this evidence?"
            description="The bytes are deleted and cannot be restored."
            okText="Prune"
            okButtonProps={{ danger: true }}
            disabled={controls.pruneDisabled}
            onConfirm={() => run(false)}
          >
            <Button danger disabled={controls.pruneDisabled}>
              Prune
            </Button>
          </Popconfirm>
        </div>
        {ageError ? (
          <div className="settings-execution-help" role="alert">
            {ageError}
          </div>
        ) : null}
        <SelfSaveMarker />
        {shown ? (
          <div className="settings-execution-help" aria-live="polite">
            {prunePreviewLines(shown).map((l) => (
              <div key={l}>{l}</div>
            ))}
          </div>
        ) : null}
      </div>
    </SettingRow>
  );
}

export function VerifierSection() {
  const form = Form.useFormInstance();
  const watched = Form.useWatch('goalVerifier', form);
  const risks = watched ? verifierRiskWarnings(watched) : [];
  return (
    <>
      <SectionHeading id="goal-verifier">goal verification</SectionHeading>
      <div className="settings-execution-help">
        Verifier-first goals: a goal's acceptance checks are drafted, approved and locked, run in a
        Docker sandbox, and judged by a panel. Off by default; with it off, goals behave as before.
      </div>
      <Alert type="info" showIcon message={VERIFIER_RESTART_NOTICE} style={{ marginBottom: 12 }} />
      <VerifierStatus />
      {risks.map((r) => (
        <Alert key={r} type="warning" showIcon style={{ marginBottom: 8 }} message={r} />
      ))}
      <SettingRow
        label="Verifier mode"
        formName="goalVerifier.mode"
        help="off: today's behaviour. optional: verify goals that qualify, and let the rest run unverified. required: a goal that cannot be verified parks for review."
      >
        <Form.Item name={['goalVerifier', 'mode']} style={NONE}>
          <Select
            options={[
              { value: 'off', label: 'off' },
              { value: 'optional', label: 'optional' },
              { value: 'required', label: 'required' },
            ]}
          />
        </Form.Item>
      </SettingRow>
      <SettingRow
        label="Small-goal budget"
        formName="goalVerifier.smallGoalUsd"
        help="In optional mode, a goal with one attempt and a cost ceiling at or below this many US dollars runs unverified (default 0.50). Required mode verifies it anyway."
      >
        <Form.Item name={['goalVerifier', 'smallGoalUsd']} rules={[usdRule]} style={NONE}>
          <InputNumber min={0} step={0.1} prefix="$" style={WIDE} />
        </Form.Item>
      </SettingRow>
      <SettingRow
        label="Origins that skip verification"
        formName="goalVerifier.skipOrigins"
        help="In optional mode, goals from these origins never wait for check approval and run unverified (default cron, watcher). Required mode verifies every origin. Clear the list to skip none."
      >
        <Form.Item name={['goalVerifier', 'skipOrigins']} style={NONE}>
          <Select mode="tags" tokenSeparators={[',', ' ']} placeholder="cron, watcher" />
        </Form.Item>
      </SettingRow>
      <SettingRow
        label="Auto-approve checks"
        formName="goalVerifier.autoApprove"
        help="never: a person approves every check set. t0: low-risk (tier T0) checks are approved without asking."
      >
        <Form.Item name={['goalVerifier', 'autoApprove']} style={NONE}>
          <Select
            options={[
              { value: 'never', label: 'never' },
              { value: 't0', label: 't0' },
            ]}
          />
        </Form.Item>
      </SettingRow>
      <SettingRow
        label="Check sandbox image"
        formName="goalVerifier.image"
        help="Digest-pinned image the checks run in, <image>@sha256:<64 hex digits>. Required once the mode is not off; get the digest with docker buildx imagetools inspect."
      >
        <Form.Item name={['goalVerifier', 'image']} rules={[imageRule]} style={NONE}>
          <Input style={MONO} placeholder="ghcr.io/example/checks@sha256:…" />
        </Form.Item>
      </SettingRow>
      <SettingRow
        label="Per-driver images"
        formName="goalVerifier.images"
        advanced
        help="One driver=image per line (postgres, sqlite, clickhouse, mysql), each digest-pinned. A driver without an image cannot run SQL checks."
      >
        <Form.Item name={['goalVerifier', 'images']} rules={[lineRule('images')]} style={NONE}>
          <Input.TextArea rows={3} style={MONO} placeholder="postgres=postgres@sha256:…" />
        </Form.Item>
      </SettingRow>
      <SettingRow
        label="Check memory"
        formName="goalVerifier.memoryMb"
        advanced
        help="Memory ceiling per check container, in MB (default 2048, at least 128)."
      >
        <Form.Item name={['goalVerifier', 'memoryMb']} style={NONE}>
          <InputNumber min={128} precision={0} style={WIDE} />
        </Form.Item>
      </SettingRow>
      <SettingRow
        label="Check disk"
        formName="goalVerifier.diskMb"
        advanced
        help="Disk quota per check container, in MB; 0 = no quota (default 8192). A daemon that cannot enforce it is flagged in the status above."
      >
        <Form.Item name={['goalVerifier', 'diskMb']} style={NONE}>
          <InputNumber min={0} precision={0} style={WIDE} />
        </Form.Item>
      </SettingRow>
      <SettingRow
        label="Max verification time"
        formName="goalVerifier.maxVerifySec"
        advanced
        help="Seconds one verification may take, 10 to 86400 (default 1800)."
      >
        <Form.Item name={['goalVerifier', 'maxVerifySec']} style={NONE}>
          <InputNumber min={10} max={86_400} precision={0} style={WIDE} />
        </Form.Item>
      </SettingRow>
      <SettingRow
        label="Judge models"
        formName="goalVerifier.judge.models"
        help="Model registry aliases, in order, that may judge rubric items. One from a different model family than the worker makes the judging independent. Empty: the first provider entry whose model is from another family is used."
      >
        <Form.Item name={['goalVerifier', 'judge', 'models']} style={NONE}>
          <Select
            mode="tags"
            tokenSeparators={[',', ' ']}
            placeholder="gpt-review, gemini-review"
          />
        </Form.Item>
      </SettingRow>
      <SettingRow
        label="Same-family judging"
        formName="goalVerifier.judge.sameFamily"
        help="With no cross-family judge: review sends rubric items to a person; allow lets the worker's own family judge and lowers the goal's verification level."
      >
        <Form.Item name={['goalVerifier', 'judge', 'sameFamily']} style={NONE}>
          <Select
            options={[
              { value: 'review', label: 'review' },
              { value: 'allow', label: 'allow' },
            ]}
          />
        </Form.Item>
      </SettingRow>
      <SettingRow
        label="Model families"
        formName="goalVerifier.families"
        advanced
        help="One alias=family per line, when a model alias's family cannot be inferred (a worker_unknown warning above)."
      >
        <Form.Item name={['goalVerifier', 'families']} rules={[lineRule('families')]} style={NONE}>
          <Input.TextArea rows={2} style={MONO} placeholder="my-model=meta" />
        </Form.Item>
      </SettingRow>
      <SettingRow
        label="Channel approvers"
        formName="goalVerifier.channelApprovers"
        help="One platform=id,id per line: the people who may approve checks from that channel."
      >
        <Form.Item
          name={['goalVerifier', 'channelApprovers']}
          rules={[lineRule('channelApprovers')]}
          style={NONE}
        >
          <Input.TextArea rows={2} style={MONO} placeholder="slack=U012ABC,U034DEF" />
        </Form.Item>
      </SettingRow>
      <SettingRow
        label="Evidence retention"
        formName="goalVerifier.evidenceRetentionDays"
        help="Days before a finished goal's evidence may be pruned (default 180). Nothing prunes automatically: use Prune evidence below or ethos goals evidence prune."
      >
        <Form.Item name={['goalVerifier', 'evidenceRetentionDays']} style={NONE}>
          <InputNumber min={1} max={36_500} precision={0} style={WIDE} addonAfter="days" />
        </Form.Item>
      </SettingRow>
      <SettingRow
        label="Listing size limit"
        formName="goalVerifier.limits.listingBytes"
        advanced
        help="Bytes of a workspace listing kept as baseline. Blank = the built-in limit."
      >
        <Form.Item name={['goalVerifier', 'limits', 'listingBytes']} style={NONE}>
          <InputNumber min={1} precision={0} style={WIDE} />
        </Form.Item>
      </SettingRow>
      <SettingRow
        label="File size limit"
        formName="goalVerifier.limits.fileBytes"
        advanced
        help="Bytes of one file read from a check container. Blank = the built-in limit."
      >
        <Form.Item name={['goalVerifier', 'limits', 'fileBytes']} style={NONE}>
          <InputNumber min={1} precision={0} style={WIDE} />
        </Form.Item>
      </SettingRow>
      <SettingRow
        label="Utility timeout"
        formName="goalVerifier.limits.utilityTimeoutSec"
        advanced
        help="Seconds for a sandbox utility step. Blank = the built-in limit."
      >
        <Form.Item name={['goalVerifier', 'limits', 'utilityTimeoutSec']} style={NONE}>
          <InputNumber min={1} precision={0} style={WIDE} />
        </Form.Item>
      </SettingRow>
      <SettingRow
        label="Prelude timeout"
        formName="goalVerifier.limits.preludeTimeoutSec"
        advanced
        help="Seconds for a check's setup prelude. Blank = the built-in limit."
      >
        <Form.Item name={['goalVerifier', 'limits', 'preludeTimeoutSec']} style={NONE}>
          <InputNumber min={1} precision={0} style={WIDE} />
        </Form.Item>
      </SettingRow>
      <SettingRow
        label="Copy-out timeout"
        formName="goalVerifier.limits.cpTimeoutSec"
        advanced
        help="Seconds to copy files out of a check container. Blank = the built-in limit."
      >
        <Form.Item name={['goalVerifier', 'limits', 'cpTimeoutSec']} style={NONE}>
          <InputNumber min={1} precision={0} style={WIDE} />
        </Form.Item>
      </SettingRow>
      <EvidencePrune />
    </>
  );
}
