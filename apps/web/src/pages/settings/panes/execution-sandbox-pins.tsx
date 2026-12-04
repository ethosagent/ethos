// Settings → Execution → Sandbox: which personalities run in a cloud sandbox. One row per
// personality (and per pin whose personality is gone), bound to `executionSandbox.for.<id>` and
// saved by the page Save (`buildSandboxPatch`, lib/sandbox.ts). The personality's Execution tab
// (`SandboxProviderSelect`) writes the same key, encoded the same way (`sandboxPinValue`).
// "Deployment default" is not offered as a pin: `for.<id>` names a provider, so a pin always
// does, and the default provider routes only `execution: remote` personalities by itself
// (`sandboxProviderFor`, packages/wiring/src/resolve-execution-posture.ts).

import { Form, Select } from 'antd';
import { usePersonalityList } from '../../../features/personalities/api/queries';
import { useSandboxProviders } from '../../../features/settings/api/execution';
import { SettingRow } from '../components/setting-row';
import { type SandboxProviderView, sandboxPinOptions } from '../lib/sandbox';

const NO_BOTTOM = { marginBottom: 0 } as const;

/** The personality ids to list: every known personality, then any pinned id no longer known. */
export function sandboxPinIds(
  personalities: readonly { id: string }[],
  pins: Readonly<Record<string, string>>,
): string[] {
  const known = personalities.map((p) => p.id);
  return [
    ...known,
    ...Object.keys(pins)
      .filter((id) => !known.includes(id))
      .sort(),
  ];
}

export function SandboxPinRowsView({
  personalities,
  pins,
  providers,
  defaultProvider,
}: {
  personalities: readonly { id: string; name?: string }[];
  pins: Readonly<Record<string, string>>;
  providers: readonly SandboxProviderView[];
  defaultProvider: string;
}) {
  const options = sandboxPinOptions(providers);
  const fallback = defaultProvider === '' ? 'none chosen' : defaultProvider;
  return (
    <>
      <div className="settings-execution-help">
        A personality runs its tools in a cloud sandbox only when it is pinned to a provider here,
        or when it declares execution: remote while Remote execution runs on is cloud sandbox (then
        it uses the Sandbox provider above, now {fallback}). Choosing a Sandbox provider alone
        routes no one. The same pin is on each personality's Execution tab.
      </div>
      {sandboxPinIds(personalities, pins).map((id) => {
        const name = personalities.find((p) => p.id === id)?.name;
        return (
          <SettingRow
            key={id}
            label={name && name !== id ? `${name} (${id})` : id}
            formName="executionSandbox.for.<id>"
            help={
              personalities.some((p) => p.id === id)
                ? undefined
                : 'No personality with this id is loaded; choose not pinned to remove the pin.'
            }
          >
            <Form.Item name={['executionSandbox', 'for', id]} style={NO_BOTTOM}>
              <Select<string> placeholder="not pinned" options={options} style={{ width: 280 }} />
            </Form.Item>
          </SettingRow>
        );
      })}
    </>
  );
}

export function SandboxPinRows() {
  const form = Form.useFormInstance();
  const pins = Form.useWatch(['executionSandbox', 'for'], form) ?? {};
  const defaultProvider = Form.useWatch(['executionSandbox', 'provider'], form) ?? '';
  const personalities = usePersonalityList();
  const providers = useSandboxProviders();
  return (
    <SandboxPinRowsView
      personalities={personalities.data?.items ?? []}
      pins={pins}
      providers={providers.data ?? []}
      defaultProvider={defaultProvider}
    />
  );
}
