// Plan 08 FIX A and FIX B UI parity: both trust pickers offer the installed plugins' CANONICAL
// ids (what their `<pluginId>/<name>` providers and backends register under, `canonicalId` from
// plugins.list), and `execution.trustedExecutionPlugins` has its Settings row, index entry,
// applies badge and save patch.

import type { PluginInfo } from '@ethosagent/web-contracts';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { Form } from 'antd';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { pluginKeys } from '../../features/plugins/api/keys';
import { installedPluginIds } from '../../features/settings/api/execution';
import { configGetFixture } from '../settings/__tests__/config-get-fixture';
import { SETTING_APPLIES } from '../settings/lib/applies';
import { sandboxFormFromConfig } from '../settings/lib/sandbox';
import { SANDBOX_SETTINGS_ENTRIES } from '../settings/lib/settings-index-sandbox';
import { SandboxTrustRows } from '../settings/panes/execution-sandbox-trust';

const plugin = (id: string, canonicalId?: string): PluginInfo => ({
  id,
  name: id,
  version: '1.0.0',
  description: null,
  source: 'user',
  path: `/data/plugins/${id}`,
  pluginContractMajor: 4,
  status: 'loaded',
  error: null,
  ...(canonicalId !== undefined ? { canonicalId } : {}),
});

function render(trustedExecutionPlugins: string[]) {
  const client = new QueryClient();
  client.setQueryData(pluginKeys.list(), {
    plugins: [plugin('ethos-plugin-acme', 'acme-io-co'), plugin('Legacy.Plugin')],
    mcpServers: [],
  });
  const initialValues = {
    executionSandbox: sandboxFormFromConfig(configGetFixture().executionSandbox),
    executionTrust: { trustedExecutionPlugins },
  };
  return renderToStaticMarkup(
    createElement(
      QueryClientProvider,
      { client },
      createElement(Form, { initialValues }, createElement(SandboxTrustRows)),
    ),
  );
}

describe('Settings: plugin trust pickers', () => {
  it('offer canonical ids, not raw disk ids', () => {
    const plugins = [
      plugin('ethos-plugin-acme', 'acme-io-co'),
      plugin('Legacy.Plugin'),
      plugin('@/'),
    ];
    expect(installedPluginIds({ plugins })).toEqual(['acme-io-co', 'legacy-plugin']);
  });

  it('render the execution-backend trust row with its form name and config key', () => {
    const html = render(['acme-io-co']);
    expect(html).toContain('Trusted execution-backend plugins');
    expect(html).toContain('execution.trustedExecutionPlugins');
    expect(html).toContain('id="executionTrust_trustedExecutionPlugins"');
    expect(html).toContain('acme-io-co');
    expect(html).not.toContain('ethos-plugin-acme');
  });

  it('is in the settings index and applies at gateway restart', () => {
    const entry = SANDBOX_SETTINGS_ENTRIES.find(
      (e) => e.formName === 'executionTrust.trustedExecutionPlugins',
    );
    expect(entry?.key).toBe('execution.trustedExecutionPlugins');
    expect(SETTING_APPLIES['executionTrust.trustedExecutionPlugins']).toBe('gateway-restart');
  });
});
