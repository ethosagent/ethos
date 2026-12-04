// Settings → Automation → Evolution (plan 05 Task F4): one control per `evolution.*` key except
// `evolution.personalities`, which is the personality editor's "Evolve this personality" switch.
// Ordinary page-Save rows (not `stateBacked`): `config.get` / `config.update` carry the block, so
// `lib/evolution-form.ts` shapes the form and the patch. Absent keys render the documented default.

import { Form, Input, InputNumber, Select, Switch } from 'antd';
import { SectionHeading } from '../components/section-heading';
import { SettingRow } from '../components/setting-row';

const MONO = { fontFamily: 'Geist Mono, monospace' } as const;
const WIDE = { width: '100%' } as const;
const NONE = { marginBottom: 0 } as const;

export function EvolutionSection() {
  return (
    <>
      <SectionHeading id="evolution">Evolution</SectionHeading>
      <SettingRow
        label="Harness evolution"
        formName="evolution.enabled"
        help="Lets `ethos harness` search for a better version of an opted-in personality. Off by default; nothing reaches a live personality without your approval in Learning."
      >
        <Form.Item name={['evolution', 'enabled']} valuePropName="checked" style={NONE}>
          <Switch />
        </Form.Item>
      </SettingRow>
      <SettingRow
        label="Eval mode"
        formName="evolution.evalMode"
        help="dry stubs tool calls. sandbox runs terminal and code tools in the personality's sandbox and stubs the rest; a run refuses unless that sandbox's attestation is strict."
      >
        <Form.Item name={['evolution', 'evalMode']} style={NONE}>
          <Select
            options={[
              { value: 'dry', label: 'dry' },
              { value: 'sandbox', label: 'sandbox' },
            ]}
          />
        </Form.Item>
      </SettingRow>
      <SettingRow
        label="Mutator model"
        formName="evolution.mutatorModel"
        help="Model alias or role that proposes changes. Blank = the default model."
      >
        <Form.Item name={['evolution', 'mutatorModel']} style={NONE}>
          <Input style={MONO} placeholder="default" />
        </Form.Item>
      </SettingRow>
      <SettingRow
        label="Max generations"
        formName="evolution.maxGenerations"
        help="Generations per run (default 5)."
      >
        <Form.Item name={['evolution', 'maxGenerations']} style={NONE}>
          <InputNumber min={1} precision={0} style={WIDE} />
        </Form.Item>
      </SettingRow>
      <SettingRow
        label="Children per generation"
        formName="evolution.childrenPerGeneration"
        help="Variants proposed each generation (default 2)."
      >
        <Form.Item name={['evolution', 'childrenPerGeneration']} style={NONE}>
          <InputNumber min={1} precision={0} style={WIDE} />
        </Form.Item>
      </SettingRow>
      <SettingRow
        label="Smoke tasks"
        formName="evolution.smokeTasks"
        advanced
        help="Train tasks a child runs before it is fully evaluated (default 5)."
      >
        <Form.Item name={['evolution', 'smokeTasks']} style={NONE}>
          <InputNumber min={1} precision={0} style={WIDE} />
        </Form.Item>
      </SettingRow>
      <SettingRow
        label="Max train tasks"
        formName="evolution.maxTrainTasks"
        help="Cap on train tasks per evaluation (default 40)."
      >
        <Form.Item name={['evolution', 'maxTrainTasks']} style={NONE}>
          <InputNumber min={1} precision={0} style={WIDE} />
        </Form.Item>
      </SettingRow>
      <SettingRow
        label="Max cost per generation"
        formName="evolution.maxCostUsdPerGeneration"
        help="USD ceiling for one generation (default 2)."
      >
        <Form.Item name={['evolution', 'maxCostUsdPerGeneration']} style={NONE}>
          <InputNumber min={0.01} step={0.5} prefix="$" style={WIDE} />
        </Form.Item>
      </SettingRow>
      <SettingRow
        label="Max cost per run"
        formName="evolution.maxCostUsdPerRun"
        help="USD ceiling for a whole run (default 10)."
      >
        <Form.Item name={['evolution', 'maxCostUsdPerRun']} style={NONE}>
          <InputNumber min={0.01} step={1} prefix="$" style={WIDE} />
        </Form.Item>
      </SettingRow>
      <SettingRow
        label="Patience"
        formName="evolution.patience"
        help="Generations without an admitted child before the run stops (default 3)."
      >
        <Form.Item name={['evolution', 'patience']} style={NONE}>
          <InputNumber min={1} precision={0} style={WIDE} />
        </Form.Item>
      </SettingRow>
      <SettingRow
        label="Held-out contenders per run"
        formName="evolution.heldout.perRun"
        advanced
        help="Best candidates tested against the held-out tasks at the end of a run (default 2)."
      >
        <Form.Item name={['evolution', 'heldout', 'perRun']} style={NONE}>
          <InputNumber min={1} precision={0} style={WIDE} />
        </Form.Item>
      </SettingRow>
      <SettingRow
        label="Held-out queries per suite version"
        formName="evolution.heldout.maxQueriesPerVersion"
        advanced
        help="Quota: how often the held-out tasks may be consulted per suite version (default 20)."
      >
        <Form.Item name={['evolution', 'heldout', 'maxQueriesPerVersion']} style={NONE}>
          <InputNumber min={1} precision={0} style={WIDE} />
        </Form.Item>
      </SettingRow>
      <SettingRow
        label="Held-out minimum delta"
        formName="evolution.heldout.minDelta"
        advanced
        help="Smallest held-out gain over the live personality that counts as a win, 0 to 1 (default 0.03)."
      >
        <Form.Item name={['evolution', 'heldout', 'minDelta']} style={NONE}>
          <InputNumber min={0} max={1} step={0.01} style={WIDE} />
        </Form.Item>
      </SettingRow>
      <SettingRow
        label="Held-out minimum verified share"
        formName="evolution.heldout.minVerifiedShare"
        advanced
        help="Share of held-out scores that must come from a verifier, 0 to 1 (default 0.7)."
      >
        <Form.Item name={['evolution', 'heldout', 'minVerifiedShare']} style={NONE}>
          <InputNumber min={0} max={1} step={0.05} style={WIDE} />
        </Form.Item>
      </SettingRow>
      <SettingRow
        label="Held-out max cost ratio"
        formName="evolution.heldout.maxCostRatio"
        advanced
        help="A winner may cost at most this multiple of live per passing task (default 1.25)."
      >
        <Form.Item name={['evolution', 'heldout', 'maxCostRatio']} style={NONE}>
          <InputNumber min={0.01} step={0.05} style={WIDE} />
        </Form.Item>
      </SettingRow>
    </>
  );
}
