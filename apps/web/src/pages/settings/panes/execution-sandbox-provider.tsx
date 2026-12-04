// Settings > Execution > Sandbox > one provider's keys (plan 08-sandbox-providers Tasks 1.2, 2.x).
//
// `execution.sandbox.providers.<name>.*` as ordinary page-Save rows, one per field of the
// web-contracts table `SandboxProviderFields`; labels and help from `SANDBOX_PROVIDER_LABELS`.
// The control follows the field's KIND, never the provider: `secret` a write-only password input
// (its redacted preview is the placeholder, blank keeps it, "Remove key" sends null, which deletes
// the line and its vault entry `execution/<provider>/<snake_field>`); `enum` a select of its
// options; `boolean` a switch (off saves as no line, so the adapter's default applies); every
// other kind a text input checked against the kind (`sandboxProviderFieldValueError`). A field
// whose `disabledWhen` capability matches this provider's declared capabilities
// (`execution.sandboxProviders`) is disabled, not hidden. A provider never run against its real
// vendor shows a "not live-verified" badge; one that is not offered says so; one whose declared
// egress is `none` warns that nothing is enforced.

import {
  type SandboxProviderFieldSpec,
  type SandboxSettingField,
  sandboxProviderFieldValueError,
} from '@ethosagent/web-contracts';
import { Alert, Button, Form, Input, Select, Switch, Tag } from 'antd';
import { formatRateUsd as usd } from '../../../lib/usage-format';
import { SettingRow } from '../components/setting-row';
import type { FormShape } from '../lib/form-shape';
import { type SandboxProviderView, sandboxFieldTable } from '../lib/sandbox';
import {
  fieldDisabled,
  SANDBOX_PROVIDER_LABELS,
  type SandboxProviderFieldRef,
  sandboxProviderFieldRefs,
} from '../lib/sandbox-providers';

const NO_BOTTOM = { marginBottom: 0 } as const;

type ProviderSettings = Readonly<Record<string, readonly SandboxSettingField[]>>;

function refOf(
  provider: string,
  field: string,
  providerSettings: ProviderSettings,
): SandboxProviderFieldRef | undefined {
  return sandboxProviderFieldRefs(providerSettings).find(
    (f) => f.provider === provider && f.field === field,
  );
}

function SecretField({
  provider,
  field,
  providerSettings,
}: {
  provider: string;
  field: string;
  providerSettings: ProviderSettings;
}) {
  const form = Form.useFormInstance<FormShape>();
  const value = Form.useWatch(['executionSandbox', 'providers'], form)?.[provider]?.[field];
  const preview = Form.useWatch(['executionSandbox', 'providerPreviews'], form)?.[provider]?.[
    field
  ];
  const set = (v: string | null) =>
    form.setFieldValue(['executionSandbox', 'providers', provider, field], v);
  const ref = refOf(provider, field, providerSettings);
  if (!ref) return null;
  const removed = value === null;
  return (
    <SettingRow
      label={ref.label.label}
      formName={ref.formName}
      help={removed ? 'Will be removed on save, along with its stored value.' : ref.label.help}
    >
      {removed ? (
        <Button onClick={() => set('')}>Undo remove</Button>
      ) : (
        <div style={{ display: 'flex', gap: 8 }}>
          <Form.Item name={['executionSandbox', 'providers', provider, field]} style={NO_BOTTOM}>
            <Input.Password
              autoComplete="new-password"
              placeholder={preview ?? ref.label.placeholder}
            />
          </Form.Item>
          {preview ? (
            <Button danger onClick={() => set(null)}>
              Remove key
            </Button>
          ) : null}
        </div>
      )}
    </SettingRow>
  );
}

/** The control for a non-secret field, by kind. Values are config.yaml text; blank = unset. */
function control(spec: SandboxProviderFieldSpec, placeholder: string, disabled: boolean) {
  if (spec.kind === 'enum') {
    return (
      <Select
        allowClear
        disabled={disabled}
        placeholder={spec.default ? `${spec.default} (default)` : placeholder}
        options={(spec.options ?? []).map((o) => ({ value: o, label: o }))}
      />
    );
  }
  return <Input disabled={disabled} placeholder={placeholder} />;
}

function PlainField({
  provider,
  field,
  view,
  providerSettings,
}: {
  provider: string;
  field: string;
  view: SandboxProviderView | undefined;
  providerSettings: ProviderSettings;
}) {
  const ref = refOf(provider, field, providerSettings);
  if (!ref) return null;
  const disabled = fieldDisabled(ref.spec, view?.capabilities);
  const path = ['executionSandbox', 'providers', provider, field];
  const warning = ref.label.warning;
  return (
    <>
      <SettingRow
        label={ref.label.label}
        formName={ref.formName}
        help={
          disabled
            ? `Disabled: this provider's declared capabilities leave it without effect. ${ref.label.help}`
            : ref.label.help
        }
      >
        {ref.spec.kind === 'boolean' ? (
          <Form.Item
            name={['executionSandbox', 'providers', provider, field]}
            style={NO_BOTTOM}
            valuePropName="checked"
            getValueProps={(v: unknown) => ({ checked: v === 'true' })}
            // Off saves as no line (blank), so the documented default (false) applies.
            normalize={(checked: boolean) => (checked ? 'true' : '')}
          >
            <Switch disabled={disabled} />
          </Form.Item>
        ) : (
          <Form.Item
            name={['executionSandbox', 'providers', provider, field]}
            style={NO_BOTTOM}
            rules={[
              {
                validator: async (_r, v: unknown) => {
                  if (typeof v !== 'string' || v === '') return;
                  const why = sandboxProviderFieldValueError(ref.spec, v);
                  if (why) throw new Error(why);
                },
              },
            ]}
          >
            {control(ref.spec, ref.label.placeholder, disabled)}
          </Form.Item>
        )}
      </SettingRow>
      {warning ? (
        // Re-rendered on every change; reads the store directly, so it is right on first render.
        <Form.Item noStyle shouldUpdate>
          {({ getFieldValue }) => {
            const value: unknown = getFieldValue(path);
            const on = ref.spec.kind === 'boolean' ? value === 'true' : Boolean(value);
            return on ? (
              <Alert type="warning" showIcon message={warning} style={{ marginBottom: 12 }} />
            ) : null;
          }}
        </Form.Item>
      ) : null}
    </>
  );
}

/** The plugin-declared intro: tag, trust, unclaimed keys, setting errors and the compute rate. */
function PluginIntro({
  provider,
  available,
}: {
  provider: string;
  available: SandboxProviderView | undefined;
}) {
  const pluginId = provider.split('/')[0] ?? provider;
  const pricing = available?.pricing;
  return (
    <>
      <div className="settings-execution-help">
        <code>{provider}</code> <Tag>plugin-declared</Tag>{' '}
        {available?.trusted === false ? <Tag color="warning">not trusted</Tag> : null}
        {pricing
          ? `Compute rate (plugin-declared): ${usd(pricing.vcpuSecondUsd)} per vCPU-second, ${usd(pricing.gibSecondUsd)} per GiB-second — ${pricing.source}, ${pricing.asOf}`
          : 'Compute rate: unknown (no rate declared; spend counts as $0)'}
      </div>
      {available?.trusted === false ? (
        <Alert
          type="warning"
          showIcon
          message={`${provider} is not trusted`}
          description={`Plugin ${pluginId} is not in Trusted plugins (execution.sandbox.trustedPlugins), so this provider is refused. Add ${pluginId} to the list above.`}
          style={{ marginBottom: 12 }}
        />
      ) : null}
      {(available?.unclaimedKeys ?? []).map((k) => (
        <Alert
          key={`unclaimed:${k}`}
          type="warning"
          showIcon
          message={`unclaimed: ${k} is not a setting this provider declares; it is ignored`}
          style={{ marginBottom: 12 }}
        />
      ))}
      {(available?.settingErrors ?? []).map((e) => (
        <Alert key={`error:${e}`} type="error" showIcon message={e} style={{ marginBottom: 12 }} />
      ))}
    </>
  );
}

export function ProviderSection({
  provider,
  available,
  providerSettings = {},
}: {
  provider: string;
  available: SandboxProviderView | undefined;
  providerSettings?: ProviderSettings;
}) {
  const fields: Readonly<Record<string, SandboxProviderFieldSpec>> =
    sandboxFieldTable(providerSettings)[provider] ?? {};
  const labels = SANDBOX_PROVIDER_LABELS[provider];
  const plugin = providerSettings[provider] !== undefined;
  return (
    <>
      {plugin ? (
        <PluginIntro provider={provider} available={available} />
      ) : (
        <div className="settings-execution-help">
          {labels ? `${labels.title}: ${labels.intro}` : provider}
          {available && !available.available && labels ? ` ${labels.unavailable}` : ''}{' '}
          {available && !available.liveVerified ? <Tag>not live-verified</Tag> : null}
          {available && !available.offered ? <Tag color="warning">not offered yet</Tag> : null}
        </div>
      )}
      {available?.configError ? (
        <Alert
          type="error"
          showIcon
          message={`${labels?.title ?? provider} refused its saved settings`}
          description={available.configError}
          style={{ marginBottom: 12 }}
        />
      ) : null}
      {available?.capabilities.egress === 'none' ? (
        <Alert
          type="warning"
          showIcon
          message={`${labels?.title ?? provider} cannot enforce egress with these settings`}
          description="Not even the cloud metadata deny floor. It refuses every workspace unless you turn on Accept unfiltered egress, and then every plan is reported honoured: false."
          style={{ marginBottom: 12 }}
        />
      ) : null}
      {Object.entries(fields).map(([field, spec]) =>
        spec.secret ? (
          <SecretField
            key={field}
            provider={provider}
            field={field}
            providerSettings={providerSettings}
          />
        ) : (
          <PlainField
            key={field}
            provider={provider}
            field={field}
            view={available}
            providerSettings={providerSettings}
          />
        ),
      )}
    </>
  );
}
