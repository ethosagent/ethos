// Settings → Automation → Eval suite (plan 02 Task F6): one labelled control per `evalSuite.*` key.
// Ordinary page-Save rows (not `stateBacked`): `config.get` / `config.update` carry the block, so
// `lib/eval-suite-form.ts` shapes the form and the patch. `config.get` resolves the block against the
// config builder's `EVAL_SUITE_DEFAULTS`, so an absent key renders that default and this file holds
// none of its own.
//
// `evalSuite.alert.origin` is three fields (decision U22): a platform picker over the platforms the
// operator has configured (plus None), that platform's bots, and a chat id. None clears the whole
// destination (`buildEvalSuitePatch` sends `origin: null`).
//
// The SWE-bench controls (decision U21, plan 02b S6) sit in a collapsed group. `forceRender` keeps them mounted while collapsed:
// settings search can still land on a row, and the page Save reads their values like any other.

import { EvalPublicSuiteIdSchema } from '@ethosagent/web-contracts';
import { useQuery } from '@tanstack/react-query';
import {
  Alert,
  Checkbox,
  Collapse,
  Form,
  Input,
  InputNumber,
  Select,
  Switch,
  Typography,
} from 'antd';
import { platformKeys } from '../../../features/communications/api/keys';
import { usePlatformsList } from '../../../features/communications/api/queries';
import { rpc } from '../../../rpc';
import { SectionHeading } from '../components/section-heading';
import { SettingRow } from '../components/setting-row';
import { BOT_PLATFORMS, botOptions, originErrors, platformOptions } from '../lib/eval-origin';

/** Public suites have their own schedule and budget, so the nightly/weekly checklist never offers them (plan 02b D5). */
const PUBLIC_IDS: readonly string[] = EvalPublicSuiteIdSchema.options;
const MONO = { fontFamily: 'Geist Mono, monospace' } as const;
const WIDE = { width: '100%' } as const;
const NONE = { marginBottom: 0 } as const;
const BLANK = 'Blank = the built-in default.';
const BUDGET =
  'USD cap for one run. No new attempt starts once projected spend would exceed it; the run ends budget-stopped.';

/** A platform's bot keys, from the same queries Communications uses (shared cache entries). */
function usePlatformBots(platform: string): readonly string[] | null {
  const query = useQuery({
    queryKey: platformKeys.bots(platform),
    queryFn: async (): Promise<{ bots: { botKey: string }[] }> => {
      if (platform === 'telegram') return rpc.platforms.botsListTelegram();
      if (platform === 'slack') return rpc.platforms.botsListSlack();
      return rpc.platforms.botsListWhatsApp();
    },
    enabled: BOT_PLATFORMS.includes(platform),
    select: (r) => r.bots.map((b) => b.botKey),
  });
  return BOT_PLATFORMS.includes(platform) ? (query.data ?? null) : null;
}

const ORIGIN = ['evalSuite', 'alert', 'origin'] as const;

function AlertDestinationRows() {
  const form = Form.useFormInstance();
  const platform: string = Form.useWatch([...ORIGIN, 'platform'], form) ?? '';
  const botKey: string = Form.useWatch([...ORIGIN, 'botKey'], form) ?? '';
  const platforms = usePlatformsList();
  const bots = usePlatformBots(platform);
  const originValue = () => ({
    platform: String(form.getFieldValue([...ORIGIN, 'platform']) ?? ''),
    chatId: String(form.getFieldValue([...ORIGIN, 'chatId']) ?? ''),
    botKey: String(form.getFieldValue([...ORIGIN, 'botKey']) ?? ''),
  });

  // One validator per dependent field: both read the whole origin, and the bots only once loaded.
  const originRule = (field: 'chatId' | 'botKey') => () => ({
    validator: async () => {
      const message = originErrors(originValue(), bots)[field];
      if (message) throw new Error(message);
    },
  });

  return (
    <>
      <SettingRow
        label="Alert destination"
        formName="evalSuite.alert.origin.platform"
        help="Where regression alerts are delivered. None = no channel; results stay in `ethos status` and the CLI. Only configured platforms are offered."
      >
        <Form.Item name={['evalSuite', 'alert', 'origin', 'platform']} style={NONE}>
          <Select
            options={platformOptions(platforms.data?.platforms, platform)}
            loading={platforms.isLoading}
            onChange={(next: string) => {
              // A different platform has different bots, and None has no chat at all.
              form.setFieldValue([...ORIGIN, 'botKey'], '');
              if (!next) form.setFieldValue([...ORIGIN, 'chatId'], '');
            }}
          />
        </Form.Item>
      </SettingRow>
      <SettingRow
        label="Alert chat id"
        formName="evalSuite.alert.origin.chatId"
        help="The chat, channel or room that receives alerts. Required whenever a platform is chosen."
      >
        <Form.Item
          name={['evalSuite', 'alert', 'origin', 'chatId']}
          style={NONE}
          dependencies={[[...ORIGIN, 'platform']]}
          rules={[originRule('chatId')]}
        >
          <Input style={MONO} disabled={!platform} placeholder={platform ? '-1001234567890' : ''} />
        </Form.Item>
      </SettingRow>
      <SettingRow
        label="Alert bot"
        formName="evalSuite.alert.origin.botKey"
        help="Which of the platform's bots delivers. Optional when the platform has one bot."
      >
        <Form.Item
          name={['evalSuite', 'alert', 'origin', 'botKey']}
          style={NONE}
          dependencies={[[...ORIGIN, 'platform']]}
          rules={[originRule('botKey')]}
        >
          <Select
            allowClear
            disabled={!platform || !BOT_PLATFORMS.includes(platform)}
            options={botOptions(bots, botKey)}
            placeholder={BOT_PLATFORMS.includes(platform) ? 'Default bot' : 'Not applicable'}
          />
        </Form.Item>
      </SettingRow>
    </>
  );
}

function PublicSuiteRows() {
  return (
    <>
      <Typography.Paragraph type="secondary" style={{ marginTop: 0, fontSize: 13 }}>
        Runs monthly when enabled. Import the dataset first in Lab → Eval → Suites.
      </Typography.Paragraph>
      <SettingRow
        label="SWE-bench Verified"
        formName="evalSuite.public.swebenchVerified.enabled"
        advanced
        help="Monthly public-benchmark run."
      >
        <Form.Item
          name={['evalSuite', 'public', 'swebenchVerified', 'enabled']}
          valuePropName="checked"
          style={NONE}
        >
          <Switch />
        </Form.Item>
      </SettingRow>
      <SettingRow
        label="SWE-bench schedule"
        formName="evalSuite.public.swebenchVerified.cron"
        advanced
        help={`5-field cron. ${BLANK}`}
      >
        <Form.Item name={['evalSuite', 'public', 'swebenchVerified', 'cron']} style={NONE}>
          <Input style={MONO} />
        </Form.Item>
      </SettingRow>
      <SettingRow
        label="SWE-bench budget"
        formName="evalSuite.public.swebenchVerified.budgetUsd"
        advanced
        help={`${BUDGET} ${BLANK}`}
      >
        <Form.Item name={['evalSuite', 'public', 'swebenchVerified', 'budgetUsd']} style={NONE}>
          <InputNumber min={0.01} step={5} precision={2} prefix="$" style={WIDE} />
        </Form.Item>
      </SettingRow>
      <SettingRow
        label="SWE-bench image registry"
        formName="evalSuite.public.swebenchVerified.registry"
        advanced
        help="Registry the per-instance images are pulled from. Blank = none configured."
      >
        <Form.Item name={['evalSuite', 'public', 'swebenchVerified', 'registry']} style={NONE}>
          <Input style={MONO} placeholder="ghcr.io/acme/swebench" />
        </Form.Item>
      </SettingRow>
      <SettingRow
        label="SWE-bench grader workers"
        formName="evalSuite.public.swebenchVerified.graderWorkers"
        advanced
        help={`Graders running at once. ${BLANK}`}
      >
        <Form.Item name={['evalSuite', 'public', 'swebenchVerified', 'graderWorkers']} style={NONE}>
          <InputNumber min={1} precision={0} style={WIDE} />
        </Form.Item>
      </SettingRow>
      <SettingRow
        label="SWE-bench Docker socket access"
        formName="evalSuite.public.swebenchVerified.allowDockerSocket"
        advanced
        help="Mounts the Docker socket into the SWE-bench grader; this is root-equivalent on this machine."
      >
        <Form.Item
          name={['evalSuite', 'public', 'swebenchVerified', 'allowDockerSocket']}
          valuePropName="checked"
          style={NONE}
        >
          <Switch />
        </Form.Item>
      </SettingRow>
      <SettingRow
        label="SWE-bench instances per run"
        formName="evalSuite.public.swebenchVerified.sample"
        advanced
        help="Instances drawn per run, with a fixed seed so months compare. 0 = every imported instance."
      >
        <Form.Item name={['evalSuite', 'public', 'swebenchVerified', 'sample']} style={NONE}>
          <InputNumber min={0} precision={0} style={WIDE} />
        </Form.Item>
      </SettingRow>
    </>
  );
}

export function EvalSuiteSection({
  suiteOptions,
  originError,
}: {
  suiteOptions: readonly string[];
  /** Why the stored alert origin does not load, from `config.get`; null when it does. */
  originError: string | null;
}) {
  return (
    <>
      <SectionHeading id="eval-suite">eval suite</SectionHeading>
      <Typography.Paragraph type="secondary" style={{ marginTop: 0, fontSize: 13 }}>
        Values equal to the default aren't written to config.yaml, so they follow future default
        changes.
      </Typography.Paragraph>
      {originError ? (
        <Alert
          type="error"
          showIcon
          style={{ marginBottom: 12 }}
          message={`Alert channel in config.yaml is invalid: ${originError}`}
          description="Pick a destination below and Save to replace it."
        />
      ) : null}
      <SettingRow
        label="Suites to run"
        formName="evalSuite.suites"
        help="Which suites the scheduled runs cover. Pick at least one."
      >
        <Form.Item name={['evalSuite', 'suites']} style={NONE}>
          <Checkbox.Group options={suiteOptions.filter((id) => !PUBLIC_IDS.includes(id))} />
        </Form.Item>
      </SettingRow>
      <SettingRow
        label="Max concurrency"
        formName="evalSuite.maxConcurrency"
        advanced
        help={`Upper limit on eval attempts running at once. ${BLANK}`}
      >
        <Form.Item name={['evalSuite', 'maxConcurrency']} style={NONE}>
          <InputNumber min={1} precision={0} style={WIDE} />
        </Form.Item>
      </SettingRow>

      <SettingRow
        label="Nightly eval"
        formName="evalSuite.nightly.enabled"
        help="A sampled run every night. Skipped on the weekly run's day. Off by default."
      >
        <Form.Item name={['evalSuite', 'nightly', 'enabled']} valuePropName="checked" style={NONE}>
          <Switch />
        </Form.Item>
      </SettingRow>
      <SettingRow
        label="Nightly schedule"
        formName="evalSuite.nightly.cron"
        help={`5-field cron. ${BLANK}`}
      >
        <Form.Item name={['evalSuite', 'nightly', 'cron']} style={NONE}>
          <Input style={MONO} />
        </Form.Item>
      </SettingRow>
      <SettingRow
        label="Nightly sample per personality"
        formName="evalSuite.nightly.samplePerPersonality"
        help={`Tasks drawn for each personality. ${BLANK}`}
      >
        <Form.Item name={['evalSuite', 'nightly', 'samplePerPersonality']} style={NONE}>
          <InputNumber min={1} precision={0} style={WIDE} />
        </Form.Item>
      </SettingRow>
      <SettingRow
        label="Nightly budget"
        formName="evalSuite.nightly.budgetUsd"
        help={`${BUDGET} Also limits the sample size. ${BLANK}`}
      >
        <Form.Item name={['evalSuite', 'nightly', 'budgetUsd']} style={NONE}>
          <InputNumber min={0.01} step={0.5} precision={2} prefix="$" style={WIDE} />
        </Form.Item>
      </SettingRow>

      <SettingRow
        label="Weekly eval"
        formName="evalSuite.weekly.enabled"
        help="A full run every week; the baseline for regression alerts. Off by default."
      >
        <Form.Item name={['evalSuite', 'weekly', 'enabled']} valuePropName="checked" style={NONE}>
          <Switch />
        </Form.Item>
      </SettingRow>
      <SettingRow
        label="Weekly schedule"
        formName="evalSuite.weekly.cron"
        help={`5-field cron. ${BLANK}`}
      >
        <Form.Item name={['evalSuite', 'weekly', 'cron']} style={NONE}>
          <Input style={MONO} />
        </Form.Item>
      </SettingRow>
      <SettingRow
        label="Weekly attempts"
        formName="evalSuite.weekly.attempts"
        help={`Attempts per task. ${BLANK}`}
      >
        <Form.Item name={['evalSuite', 'weekly', 'attempts']} style={NONE}>
          <InputNumber min={1} precision={0} style={WIDE} />
        </Form.Item>
      </SettingRow>
      <SettingRow
        label="Weekly budget"
        formName="evalSuite.weekly.budgetUsd"
        help={`${BUDGET} ${BLANK}`}
      >
        <Form.Item name={['evalSuite', 'weekly', 'budgetUsd']} style={NONE}>
          <InputNumber min={0.01} step={1} precision={2} prefix="$" style={WIDE} />
        </Form.Item>
      </SettingRow>

      <AlertDestinationRows />
      <SettingRow
        label="Alert on a clean run"
        formName="evalSuite.alert.onClean"
        help="Also send a line when nothing regressed. Off = only regressions are sent."
      >
        <Form.Item name={['evalSuite', 'alert', 'onClean']} valuePropName="checked" style={NONE}>
          <Switch />
        </Form.Item>
      </SettingRow>

      <Collapse
        ghost
        size="small"
        style={{ marginTop: 8 }}
        items={[
          {
            key: 'public-suites',
            forceRender: true,
            label: (
              <Typography.Text type="secondary" style={{ fontSize: 13 }}>
                Public suites
              </Typography.Text>
            ),
            children: <PublicSuiteRows />,
          },
        ]}
      />
    </>
  );
}
