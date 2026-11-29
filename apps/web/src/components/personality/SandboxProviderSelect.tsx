import { Select, Typography } from 'antd';
import { useConfig } from '../../features/config/api/queries';
import { useSandboxProviders } from '../../features/settings/api/execution';
import { useConfigUpdate } from '../../features/settings/api/mutations';
import type { ConfigUpdatePatch } from '../../pages/settings/lib/config-types';
import type { SandboxProviderView } from '../../pages/settings/lib/sandbox';

// The per-personality sandbox provider (`execution.sandbox.for.<id>`, plan 08-sandbox-providers
// Task 0.10). It saves itself through `config.update` on change: the personality editor's own
// save bar writes the personality files, not config.yaml. Blank = use the deployment default.

export const USE_DEFAULT = '';

/** The `config.update` patch for one personality's choice; the default option removes the key. */
export function personalityProviderPatch(id: string, value: string): ConfigUpdatePatch {
  return { executionSandbox: { for: { [id]: value === USE_DEFAULT ? null : value } } };
}

export function SandboxProviderSelectView({
  value,
  defaultProvider,
  providers,
  onChange,
  disabled,
}: {
  value: string;
  defaultProvider: string | null;
  providers: readonly SandboxProviderView[];
  onChange: (value: string) => void;
  disabled?: boolean;
}) {
  const defaultLabel = defaultProvider
    ? `use the deployment default (${defaultProvider})`
    : 'use the deployment default (none chosen)';
  return (
    <div style={{ display: 'flex', alignItems: 'center', gap: 12, flexWrap: 'wrap' }}>
      <Typography.Text style={{ fontSize: 13 }}>Cloud sandbox provider</Typography.Text>
      <Select<string>
        value={value}
        onChange={onChange}
        disabled={disabled ?? false}
        style={{ width: 280 }}
        options={[
          { value: USE_DEFAULT, label: defaultLabel },
          ...providers.map((p) => ({
            value: p.name,
            label: p.available ? p.name : `${p.name} — not available`,
          })),
        ]}
      />
    </div>
  );
}

export function SandboxProviderSelect({ id }: { id: string }) {
  const config = useConfig();
  const providers = useSandboxProviders();
  const save = useConfigUpdate();
  const sandbox = config.data?.executionSandbox;
  return (
    <div style={{ marginTop: 16 }}>
      <SandboxProviderSelectView
        value={sandbox?.for[id] ?? USE_DEFAULT}
        defaultProvider={sandbox?.provider ?? null}
        providers={providers.data ?? []}
        onChange={(value) => save.mutate(personalityProviderPatch(id, value))}
        disabled={!sandbox || save.isPending}
      />
      <Typography.Paragraph type="secondary" style={{ fontSize: 12, marginTop: 8 }}>
        Saved to config.yaml as execution.sandbox.for.{id} when you change it. Applies at gateway
        restart. Only used when this personality runs in a cloud sandbox.
      </Typography.Paragraph>
    </div>
  );
}
