import { Select, Typography } from 'antd';
import { useConfig } from '../../features/config/api/queries';
import { useSandboxProviders } from '../../features/settings/api/execution';
import { useConfigUpdate } from '../../features/settings/api/mutations';
import type { ConfigUpdatePatch } from '../../pages/settings/lib/config-types';
import {
  type SandboxProviderView,
  sandboxPinOptions,
  sandboxPinValue,
} from '../../pages/settings/lib/sandbox';

// The per-personality sandbox provider (`execution.sandbox.for.<id>`, plan 08-sandbox-providers
// Task 0.10). It saves itself through `config.update` on change: the personality editor's own
// save bar writes the personality files, not config.yaml. Settings → Execution → Sandbox edits
// the same key through the page Save (`buildSandboxPatch`); both encode a choice with
// `sandboxPinValue`. Blank = not pinned.

export const USE_DEFAULT = '';

/** The `config.update` patch for one personality's choice; "not pinned" removes the key. */
export function personalityProviderPatch(id: string, value: string): ConfigUpdatePatch {
  return { executionSandbox: { for: { [id]: sandboxPinValue(value) } } };
}

export function SandboxProviderSelectView({
  value,
  providers,
  onChange,
  disabled,
}: {
  value: string;
  providers: readonly SandboxProviderView[];
  onChange: (value: string) => void;
  disabled?: boolean;
}) {
  return (
    <div style={{ display: 'flex', alignItems: 'center', gap: 12, flexWrap: 'wrap' }}>
      <Typography.Text style={{ fontSize: 13 }}>Cloud sandbox provider</Typography.Text>
      <Select<string>
        value={value}
        onChange={onChange}
        disabled={disabled ?? false}
        style={{ width: 280 }}
        options={sandboxPinOptions(providers)}
      />
    </div>
  );
}

/** The help under the select: what a pin does, and the one other way into a sandbox. */
export function sandboxPinHelp(id: string, defaultProvider: string | null): string {
  const fallback = defaultProvider
    ? `the deployment default (${defaultProvider})`
    : 'the deployment default (none chosen)';
  return (
    `Choosing a provider here is what routes this personality's tools into that cloud sandbox ` +
    `(saved to config.yaml as execution.sandbox.for.${id}; applies at gateway restart). ` +
    `Not pinned, it runs in a sandbox only if it declares execution: remote while execution.remote ` +
    `is sandbox, and then on ${fallback}; otherwise its tools run on its normal posture.`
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
        providers={providers.data ?? []}
        onChange={(value) => save.mutate(personalityProviderPatch(id, value))}
        disabled={!sandbox || save.isPending}
      />
      <Typography.Paragraph type="secondary" style={{ fontSize: 12, marginTop: 8 }}>
        {sandboxPinHelp(id, sandbox?.provider ?? null)}
      </Typography.Paragraph>
    </div>
  );
}
