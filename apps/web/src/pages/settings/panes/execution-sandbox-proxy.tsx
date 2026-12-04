// Settings > Execution > Sandbox > credential proxy (plan 08 Wave 4, Task 4.2).
//
// One row group per `execution.sandbox.env.<NAME>` binding: `execution.sandbox.proxy.<NAME>.enabled`,
// `.hosts`, `.header` and `.prefix`, ordinary page-Save rows. The provider's own egress proxy then
// adds the header outside the box for those hosts, and the value never enters the box. The switch
// is disabled, with the reason, when the selected provider's effective `credentialProxy` is false
// (`proxyDisabledReason`); config.update refuses the same write server-side
// (apps/web-api services/config/sandbox.ts `setSandboxProxy`). Names and hosts only: the value is
// write-only on the env row above.

import {
  SandboxProxyDefaultHeader,
  sandboxProxyHeaderError,
  sandboxProxyHostError,
  sandboxProxyPrefixError,
} from '@ethosagent/web-contracts';
import { Alert, Form, Input, Select, Switch } from 'antd';
import { SettingRow } from '../components/setting-row';
import type { FormShape } from '../lib/form-shape';
import { proxyDisabledReason, type SandboxProviderView } from '../lib/sandbox';

const NO_BOTTOM = { marginBottom: 0 } as const;

const fieldRule = (check: (v: string) => string | null) => ({
  validator: async (_: unknown, v: unknown) => {
    const values = Array.isArray(v) ? v : typeof v === 'string' && v !== '' ? [v] : [];
    for (const value of values) {
      const why = check(String(value));
      if (why) throw new Error(`'${value}' ${why}`);
    }
  },
});

function ProxyGroup({
  binding,
  disabledReason,
}: {
  binding: string;
  disabledReason: string | null;
}) {
  const form = Form.useFormInstance<FormShape>();
  const at = ['executionSandbox', 'proxy', binding];
  const enabled: boolean = Form.useWatch([...at, 'enabled'], form) ?? false;
  const error: string | null = Form.useWatch([...at, 'error'], form) ?? null;
  // An entry already on keeps its switch usable, so it can always be turned off.
  const lock = disabledReason !== null && !enabled;
  return (
    <>
      {error ? (
        <Alert
          type="error"
          showIcon
          message={`${binding}: refused until fixed`}
          description={error}
        />
      ) : null}
      <SettingRow
        label={`Proxy ${binding} outside the box`}
        formName="executionSandbox.proxy.<NAME>.enabled"
        help={
          lock
            ? disabledReason
            : `When on, ${binding} never enters the box: the provider adds it as a header to HTTPS requests for the hosts below only. Applies at gateway restart.`
        }
      >
        <Form.Item
          name={['executionSandbox', 'proxy', binding, 'enabled']}
          style={NO_BOTTOM}
          valuePropName="checked"
        >
          <Switch disabled={lock} aria-label={`Proxy ${binding}`} />
        </Form.Item>
      </SettingRow>
      <SettingRow
        label={`${binding} hosts`}
        formName="executionSandbox.proxy.<NAME>.hosts"
        help="Exact hostnames that receive the header; each must already be allowed by the personality's egress. Wildcards are refused."
      >
        <Form.Item
          name={['executionSandbox', 'proxy', binding, 'hosts']}
          style={NO_BOTTOM}
          rules={[fieldRule(sandboxProxyHostError)]}
        >
          <Select mode="tags" placeholder="api.github.com" tokenSeparators={[',', ' ']} />
        </Form.Item>
      </SettingRow>
      <SettingRow
        label={`${binding} header`}
        formName="executionSandbox.proxy.<NAME>.header"
        help={`The header the provider sets (default ${SandboxProxyDefaultHeader}). Host, cookie, framing and hop-by-hop headers are refused.`}
        advanced
      >
        <Form.Item
          name={['executionSandbox', 'proxy', binding, 'header']}
          style={NO_BOTTOM}
          rules={[fieldRule(sandboxProxyHeaderError)]}
        >
          <Input placeholder={SandboxProxyDefaultHeader} />
        </Form.Item>
      </SettingRow>
      <SettingRow
        label={`${binding} prefix`}
        formName="executionSandbox.proxy.<NAME>.prefix"
        help="Text before the secret in the header value: 'Bearer ' for Authorization by default, nothing for any other header. Leave empty for no prefix."
        advanced
      >
        <Form.Item
          name={['executionSandbox', 'proxy', binding, 'prefix']}
          style={NO_BOTTOM}
          rules={[fieldRule(sandboxProxyPrefixError)]}
        >
          <Input placeholder="Bearer " />
        </Form.Item>
      </SettingRow>
    </>
  );
}

/** A proxy group for every env binding on the page (a new binding's fields start empty = defaults). */
export function SandboxProxyRows({ selected }: { selected: SandboxProviderView | undefined }) {
  const form = Form.useFormInstance<FormShape>();
  const env: Record<string, string | null> = Form.useWatch(['executionSandbox', 'env'], form) ?? {};
  const names = Object.keys(env).filter((n) => env[n] !== null);
  if (names.length === 0) return null;
  const reason = proxyDisabledReason(selected);
  return (
    <>
      <div className="settings-execution-help">
        Credential proxy: instead of injecting a bound secret into each command, the provider adds
        it as a header outside the box, for the listed hosts only.
      </div>
      {names.map((n) => (
        <ProxyGroup key={n} binding={n} disabledReason={reason} />
      ))}
    </>
  );
}
