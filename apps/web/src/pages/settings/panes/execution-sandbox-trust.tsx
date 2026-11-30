// Settings > Execution > Sandbox > plugin trust and startup probe (plan 08 Wave 3, S13/S14; FIX B).
//
// `execution.sandbox.trustedPlugins`, `execution.trustedExecutionPlugins` (each the whole list;
// empty clears the key) and `execution.sandbox.probe`, ordinary page-Save rows whose `formName`
// is the dotted path in `config.get`'s `executionSandbox` / `executionTrust` blocks. Both pickers
// offer the INSTALLED plugins' canonical ids (`useInstalledPluginIds`, FIX A) plus any id already
// saved, so a stale one can still be removed. Fail closed is enforced server-side, not by this
// form: `guardedSandboxProviderRegistry` (packages/wiring/src/sandbox-trust-gate.ts) and
// `guardedExecutionRegistry` (packages/wiring/src/execution-trust-gate.ts), pinned by
// packages/wiring/src/__tests__/sandbox-trust-gate.test.ts and execution-trust-gate.test.ts.

import { Form, Select, Switch } from 'antd';
import { useInstalledPluginIds } from '../../../features/settings/api/execution';
import { SettingRow } from '../components/setting-row';
import type { FormShape } from '../lib/form-shape';

const NO_BOTTOM = { marginBottom: 0 } as const;

/** The two plugin trust lists: same picker, same fail-closed rule, different gate. */
const TRUST_ROWS = [
  {
    label: 'Trusted plugins',
    name: ['executionSandbox', 'trustedPlugins'],
    help: 'Plugin providers (<pluginId>/<name>) are refused until their plugin is listed here (execution.sandbox.trustedPlugins). Built-in providers are always allowed. Empty trusts no plugin (fail closed). Applies at gateway restart.',
  },
  {
    label: 'Trusted execution-backend plugins',
    name: ['executionTrust', 'trustedExecutionPlugins'],
    help: 'Plugin execution backends (<pluginId>/<name>) run model-directed code and are refused until their plugin is listed here (execution.trustedExecutionPlugins). Built-in local, docker and ssh are always allowed. Empty trusts no plugin (fail closed). Applies at gateway restart.',
  },
] as const;

/** One trust list: the installed plugins' canonical ids plus the ids already saved, sorted. */
function TrustRow({ label, name, help }: (typeof TRUST_ROWS)[number]) {
  const form = Form.useFormInstance<FormShape>();
  const installed = useInstalledPluginIds();
  const path = [...name];
  const saved: string[] = Form.useWatch(path, form) ?? [];
  const ids = [...new Set([...(installed.data ?? []), ...saved])].sort();
  return (
    <SettingRow label={label} formName={name.join('.')} help={help}>
      {/* settings-index-group: plugin-trust — `name={path}` is opaque to the source scan;
          the group id names the two trust-list entries in settings-index-sandbox.ts. */}
      <Form.Item name={path} style={NO_BOTTOM}>
        <Select
          mode="multiple"
          allowClear
          placeholder="No plugin trusted"
          loading={installed.isLoading}
          options={ids.map((id) => ({ value: id, label: id }))}
        />
      </Form.Item>
    </SettingRow>
  );
}

export function SandboxTrustRows() {
  return (
    <>
      {TRUST_ROWS.map((row) => (
        <TrustRow key={row.label} {...row} />
      ))}
      <SettingRow
        label="Probe first-party providers at startup"
        formName="executionSandbox.probe"
        help="Plugin providers are always probed, once per package version and claim set; first-party ones only when this is on (it costs one throwaway box). A failed claim is downgraded and shown on the Sandboxes page and in ethos doctor (execution.sandbox.probe). Applies at gateway restart."
      >
        <Form.Item name={['executionSandbox', 'probe']} style={NO_BOTTOM} valuePropName="checked">
          <Switch />
        </Form.Item>
      </SettingRow>
    </>
  );
}
