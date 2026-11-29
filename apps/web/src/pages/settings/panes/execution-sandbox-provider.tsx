// Settings > Execution > Sandbox > one provider's keys (plan 08-sandbox-providers Task 1.2).
//
// `execution.sandbox.providers.<name>.*` as ordinary page-Save rows, one per field of the
// web-contracts table `SandboxProviderFields`; labels and help from `SANDBOX_PROVIDER_LABELS`.
// A `secret` field is write-only: a password input that never holds the stored value (its
// redacted preview is the placeholder), blank keeps it, "Remove key" sends null, which deletes
// the line and its vault entry (`execution/<provider>/<snake_field>`). For E2B, setting `domain`
// makes it declare `regions: 'operator'`, which enables the Region control above once saved
// (the provider list reads the saved config).

import { type SandboxProviderFieldSpec, SandboxProviderFields } from '@ethosagent/web-contracts';
import { Button, Form, Input } from 'antd';
import { SettingRow } from '../components/setting-row';
import type { FormShape } from '../lib/form-shape';
import type { SandboxProviderView } from '../lib/sandbox';
import { SANDBOX_PROVIDER_LABELS, sandboxProviderFieldRefs } from '../lib/sandbox-providers';

const NO_BOTTOM = { marginBottom: 0 } as const;

function SecretField({ provider, field }: { provider: string; field: string }) {
  const form = Form.useFormInstance<FormShape>();
  const value = Form.useWatch(['executionSandbox', 'providers'], form)?.[provider]?.[field];
  const preview = Form.useWatch(['executionSandbox', 'providerPreviews'], form)?.[provider]?.[
    field
  ];
  const set = (v: string | null) =>
    form.setFieldValue(['executionSandbox', 'providers', provider, field], v);
  const ref = sandboxProviderFieldRefs().find((f) => f.provider === provider && f.field === field);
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

function PlainField({ provider, field }: { provider: string; field: string }) {
  const ref = sandboxProviderFieldRefs().find((f) => f.provider === provider && f.field === field);
  if (!ref) return null;
  return (
    <SettingRow label={ref.label.label} formName={ref.formName} help={ref.label.help}>
      <Form.Item name={['executionSandbox', 'providers', provider, field]} style={NO_BOTTOM}>
        <Input placeholder={ref.label.placeholder} />
      </Form.Item>
    </SettingRow>
  );
}

export function ProviderSection({
  provider,
  available,
}: {
  provider: string;
  available: SandboxProviderView | undefined;
}) {
  const fields: Readonly<Record<string, SandboxProviderFieldSpec>> =
    SandboxProviderFields[provider] ?? {};
  const labels = SANDBOX_PROVIDER_LABELS[provider];
  return (
    <>
      <div className="settings-execution-help">
        {labels ? `${labels.title}: ${labels.intro}` : provider}
        {available && !available.available && labels ? ` ${labels.unavailable}` : ''}
      </div>
      {Object.entries(fields).map(([field, spec]) =>
        spec.secret ? (
          <SecretField key={field} provider={provider} field={field} />
        ) : (
          <PlainField key={field} provider={provider} field={field} />
        ),
      )}
    </>
  );
}
