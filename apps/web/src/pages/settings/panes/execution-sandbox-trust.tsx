// Settings > Execution > Sandbox > plugin trust and startup probe (plan 08 Wave 3, S13/S14).
//
// `execution.sandbox.trustedPlugins` (the whole list; empty clears the key) and
// `execution.sandbox.probe`, both ordinary page-Save rows whose `formName` is the dotted path in
// `config.get`'s `executionSandbox` block. The picker offers the INSTALLED plugin ids plus any id
// already saved, so a stale one can still be removed. Fail closed is enforced server-side, not
// by this form: `guardedSandboxProviderRegistry` (packages/wiring/src/sandbox-trust-gate.ts),
// pinned by packages/wiring/src/__tests__/sandbox-trust-gate.test.ts.

import { Form, Select, Switch } from 'antd';
import { useInstalledPluginIds } from '../../../features/settings/api/execution';
import { SettingRow } from '../components/setting-row';
import type { FormShape } from '../lib/form-shape';

const NO_BOTTOM = { marginBottom: 0 } as const;

export function SandboxTrustRows() {
  const form = Form.useFormInstance<FormShape>();
  const installed = useInstalledPluginIds();
  const saved = Form.useWatch(['executionSandbox', 'trustedPlugins'], form) ?? [];
  const ids = [...new Set([...(installed.data ?? []), ...saved])].sort();
  return (
    <>
      <SettingRow
        label="Trusted plugins"
        formName="executionSandbox.trustedPlugins"
        help="Plugin providers (<pluginId>/<name>) are refused until their plugin is listed here (execution.sandbox.trustedPlugins). Built-in providers are always allowed. Empty trusts no plugin (fail closed). Applies at gateway restart."
      >
        <Form.Item name={['executionSandbox', 'trustedPlugins']} style={NO_BOTTOM}>
          <Select
            mode="multiple"
            allowClear
            placeholder="No plugin trusted"
            loading={installed.isLoading}
            options={ids.map((id) => ({ value: id, label: id }))}
          />
        </Form.Item>
      </SettingRow>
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
