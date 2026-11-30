import type { SandboxSettingField } from '@ethosagent/web-contracts';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { Form } from 'antd';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { SandboxHealth } from '../../features/sandboxes/components/SandboxHealth';
import { configGetFixture } from '../settings/__tests__/config-get-fixture';
import {
  type SandboxProviderView,
  sandboxFormFromConfig,
  sandboxProviderOption,
} from '../settings/lib/sandbox';
import { SANDBOX_SETTINGS_ENTRIES } from '../settings/lib/settings-index-sandbox';
import { ProviderSection } from '../settings/panes/execution-sandbox-provider';
import { SandboxTrustRows } from '../settings/panes/execution-sandbox-trust';

// Plan 08 Wave 3 UI parity: trusted plugins, the startup probe, a plugin provider's declared
// fields through the SAME field components, and the probe/pricing lines `ethos doctor` prints.

const NAME = 'sandbox-example/local';
const FIELDS: SandboxSettingField[] = [
  { key: 'apiToken', label: 'API token', kind: 'secret' },
  { key: 'mode', label: 'Mode', kind: 'select', options: ['fast', 'safe'] },
  { key: 'slots', label: 'Slots', kind: 'number', min: 1, max: 8 },
  { key: 'verbose', label: 'Verbose', kind: 'boolean' },
];

const config = () => {
  const base = configGetFixture().executionSandbox;
  return {
    ...base,
    trustedPlugins: ['sandbox-example'],
    probe: true,
    providerSettings: { [NAME]: FIELDS },
    providers: { ...base.providers, [NAME]: { mode: 'fast', slots: '2', verbose: 'true' } },
    providerPreviews: { ...base.providerPreviews, [NAME]: { apiToken: 'sk-…wxyz' } },
  };
};

const CAPS: SandboxProviderView['capabilities'] = {
  provider: NAME,
  hibernate: 'none',
  resumeIdentity: 'same',
  snapshotTtlMs: null,
  snapshot: false,
  egress: 'none',
  egressLive: false,
  stdin: true,
  ports: 'none',
  fork: false,
  gpu: false,
  regions: 'unpinnable',
  selfHosted: false,
  maxSessionMs: null,
  idleBackstop: 'none',
  credentialProxy: false,
};

const view = (over: Partial<SandboxProviderView> = {}): SandboxProviderView => ({
  name: NAME,
  available: true,
  source: 'plugin',
  trusted: true,
  probed: true,
  offered: true,
  liveVerified: false,
  capabilities: CAPS,
  declared: CAPS,
  metrics: {
    workspaces: 0,
    restores: 0,
    restoreP50Ms: null,
    restoreP95Ms: null,
    pauseRefusals: 0,
    downgrades: 0,
    seedSnapshots: 0,
  },
  ...over,
});

const initial = () => {
  const form = sandboxFormFromConfig(config());
  return { executionSandbox: form };
};

const section = (available: SandboxProviderView | undefined) =>
  renderToStaticMarkup(
    createElement(
      Form,
      { initialValues: initial() },
      createElement(ProviderSection, {
        provider: NAME,
        available,
        providerSettings: { [NAME]: FIELDS },
      }),
    ),
  );

describe('Settings: trusted plugins and probe', () => {
  it('render rows with their form names', () => {
    const html = renderToStaticMarkup(
      createElement(
        QueryClientProvider,
        { client: new QueryClient() },
        createElement(Form, { initialValues: initial() }, createElement(SandboxTrustRows)),
      ),
    );
    expect(html).toContain('Trusted plugins');
    expect(html).toContain('execution.sandbox.trustedPlugins');
    expect(html).toContain('id="executionSandbox_trustedPlugins"');
    expect(html).toContain('sandbox-example');
    expect(html).toContain('fail closed');
    expect(html).toContain('Probe first-party providers at startup');
    expect(html).toContain('execution.sandbox.probe');
    expect(html).toContain('id="executionSandbox_probe"');
    expect(html).toContain('role="switch"');
  });

  it('are in the settings index', () => {
    const forms = SANDBOX_SETTINGS_ENTRIES.map((e) => e.formName);
    expect(forms).toContain('executionSandbox.trustedPlugins');
    expect(forms).toContain('executionSandbox.probe');
    expect(forms).toContain('executionSandbox.providers.<pluginId>/<name>.<key>');
  });
});

describe('Settings: a plugin provider section', () => {
  it('renders each declared field by kind, secret as a write-only password with its preview', () => {
    const html = section(view());
    expect(html).toContain(NAME);
    expect(html).toContain('plugin-declared');
    expect(html).toContain(`id="executionSandbox_providers_${NAME}_apiToken" type="password"`);
    // The preview is the placeholder (Form.useWatch fills it after mount, so it is not in static
    // markup); the form carries it, and the stored value itself never reaches the input.
    expect(sandboxFormFromConfig(config()).providerPreviews[NAME]?.apiToken).toBe('sk-…wxyz');
    expect(sandboxFormFromConfig(config()).providers[NAME]?.apiToken).toBe('');
    expect(html).toContain('ant-select'); // select
    expect(html).toContain('Slots');
    expect(html).toContain('Verbose');
    expect(html).toContain('role="switch"');
  });

  it('shows the declared rate, or says it is unknown', () => {
    const priced = section(
      view({
        pricing: {
          vcpuSecondUsd: 0.00002,
          gibSecondUsd: 0.000005,
          source: 'vendor',
          asOf: '2026-01-01',
        },
      }),
    );
    expect(priced).toContain('Compute rate (plugin-declared): $0.00002 per vCPU-second');
    expect(priced).toContain('vendor, 2026-01-01');
    expect(section(view())).toContain(
      'Compute rate: unknown (no rate declared; spend counts as $0)',
    );
  });

  it('warns when not trusted, and for unclaimed keys and setting errors', () => {
    const html = section(
      view({ trusted: false, unclaimedKeys: ['stray'], settingErrors: ['slots: 99 is above 8'] }),
    );
    expect(html).toContain('not trusted');
    expect(html).toContain('execution.sandbox.trustedPlugins');
    expect(html).toContain(
      'unclaimed: stray is not a setting this provider declares; it is ignored',
    );
    expect(html).toContain('slots: 99 is above 8');
  });
});

describe('provider select notes', () => {
  it('flags an untrusted plugin and a failed probe, and keeps both selectable', () => {
    const o = sandboxProviderOption(
      view({
        trusted: false,
        probe: { provider: NAME, version: '1.0.0', ranAt: 0, status: 'failed', findings: [] },
      }),
    );
    expect(o.label).toContain('plugin not trusted');
    expect(o.label).toContain('probe failed');
    expect(o.disabled).toBe(false);
    expect(sandboxProviderOption(view()).label).not.toContain('probe failed');
  });
});

describe('Sandboxes page health: the doctor lines', () => {
  const health = (p: Record<string, unknown>) =>
    renderToStaticMarkup(
      createElement(SandboxHealth, {
        health: {
          live: true,
          shown: true,
          devProviderActive: false,
          providers: [
            {
              name: NAME,
              registered: true,
              available: true,
              credentials: 'ok',
              region: 'n/a',
              ...p,
            },
          ],
          rowsByState: {},
          orphans: null,
          lostGoals: 0,
        },
      }),
    );

  it('shows trust, the probe, effective beside declared, and plugin pricing', () => {
    const html = health({
      source: 'plugin',
      trusted: false,
      probe: {
        provider: NAME,
        version: '1.2.3',
        ranAt: Date.UTC(2026, 0, 2),
        status: 'downgraded',
        findings: [
          {
            capability: 'hibernate',
            declared: 'memory',
            effective: 'none',
            reason: 'pause failed',
          },
        ],
      },
      pricing: {
        basis: 'plugin-declared',
        rate: {
          vcpuSecondUsd: 0.00002,
          gibSecondUsd: 0.000005,
          source: 'vendor',
          asOf: '2026-01-01',
        },
      },
    });
    expect(html).toContain('plugin · NOT trusted');
    expect(html).toContain('probe: downgraded (v1.2.3, 2026-01-02');
    expect(html).toContain('hibernate: effective none (declared memory) — pause failed');
    expect(html).toContain(
      'pricing: plugin-declared $0.00002/vCPU-s, $0.000005/GiB-s (vendor, 2026-01-01)',
    );
  });

  it('shows pending, unknown pricing and a trusted tag; nothing for a built-in', () => {
    const html = health({
      source: 'plugin',
      trusted: true,
      probe: 'pending',
      pricing: { basis: 'unknown' },
    });
    expect(html).toContain('plugin · trusted');
    expect(html).toContain('probe: pending');
    expect(html).toContain('pricing: unknown (no rate declared; spend counts as $0)');
    const builtin = health({ source: 'builtin' });
    expect(builtin).not.toContain('probe:');
    expect(builtin).not.toContain('pricing:');
  });
});
