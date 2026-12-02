// Plan 08 Wave 2 Settings: the generic field kinds render by kind (never by provider), a
// `disabledWhen` capability disables its control, a provider that is not offered (Fly Machines)
// is a disabled option in both provider selects, and every adapter never run against its real
// vendor carries a "not live-verified" badge. `.test.ts` + createElement (the vitest glob).

import { SandboxProviderFields } from '@ethosagent/web-contracts';
import { Form } from 'antd';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import {
  type SandboxProviderView,
  sandboxFormFromConfig,
  sandboxProviderOption,
} from '../lib/sandbox';
import { fieldDisabled } from '../lib/sandbox-providers';
import { ProviderSection } from '../panes/execution-sandbox-provider';
import { configGetFixture } from './config-get-fixture';

const CAPS: SandboxProviderView['capabilities'] = {
  provider: 'x',
  hibernate: 'filesystem',
  resumeIdentity: 'same',
  snapshotTtlMs: null,
  snapshot: true,
  egress: 'cidr+domain',
  egressLive: false,
  stdin: true,
  ports: 'none',
  fork: false,
  gpu: true,
  regions: 'operator',
  selfHosted: false,
  maxSessionMs: null,
  idleBackstop: 'terminate',
  credentialProxy: false,
};
const view = (over: Partial<SandboxProviderView> = {}, caps: Partial<typeof CAPS> = {}) =>
  ({
    name: 'x',
    available: false,
    source: 'builtin',
    trusted: true,
    probed: false,
    offered: true,
    liveVerified: false,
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
    capabilities: { ...CAPS, ...caps },
    declared: { ...CAPS, ...caps },
  }) satisfies SandboxProviderView;

const render = (provider: string, available: SandboxProviderView | undefined, form = {}) =>
  renderToStaticMarkup(
    createElement(
      Form,
      {
        initialValues: {
          executionSandbox: {
            ...sandboxFormFromConfig(configGetFixture().executionSandbox),
            ...form,
          },
        },
      },
      createElement(ProviderSection, { provider, available }),
    ),
  );

describe('provider select options', () => {
  it('a provider that is not offered is listed, disabled, and says why', () => {
    expect(sandboxProviderOption(view({ name: 'fly-machines', offered: false }))).toEqual({
      value: 'fly-machines',
      label: 'fly-machines — needs a live exec check before use; see docs',
      disabled: true,
    });
  });

  it('an offered provider says when it is unavailable or not live-verified', () => {
    expect(sandboxProviderOption(view({ name: 'modal' })).label).toBe(
      'modal — not available, not live-verified',
    );
    expect(
      sandboxProviderOption(view({ name: 'e2b', available: true, liveVerified: true })),
    ).toEqual({ value: 'e2b', label: 'e2b', disabled: false });
  });

  it('a provider whose saved settings were refused says so, and the pane shows the error (S6)', () => {
    const refused = view({
      name: 'agentcore',
      configError: 'workspaceMount: wrong number of fields',
    });
    expect(sandboxProviderOption(refused).label).toBe(
      'agentcore — settings refused, not live-verified',
    );
    const html = render('agentcore', refused);
    expect(html).toContain('refused its saved settings');
    expect(html).toContain('workspaceMount: wrong number of fields');
  });

  it('the personality Execution tab select uses the same options', async () => {
    const { SandboxProviderSelectView } = await import(
      '../../../components/personality/SandboxProviderSelect'
    );
    const { sandboxPinOptions } = await import('../lib/sandbox');
    expect(SandboxProviderSelectView.toString()).toContain('sandboxPinOptions');
    expect(sandboxPinOptions.toString()).toContain('sandboxProviderOption');
  });
});

describe('disabledWhen', () => {
  const gpu = SandboxProviderFields.modal?.gpu;
  const ttl = SandboxProviderFields.modal?.snapshotTtlHours;
  it('disables a field when its capability matches, never without a catalog', () => {
    if (!gpu || !ttl) throw new Error('modal rows missing');
    expect(fieldDisabled(gpu, { ...CAPS, gpu: false })).toBe(true);
    expect(fieldDisabled(gpu, CAPS)).toBe(false);
    expect(fieldDisabled(ttl, { ...CAPS, snapshot: false })).toBe(true);
    expect(fieldDisabled(gpu, undefined)).toBe(false);
  });

  it('renders the matched control disabled, with the reason', () => {
    const html = render('modal', view({ name: 'modal' }, { gpu: false }));
    expect(html).toContain('Disabled: this provider');
    expect(html).toMatch(
      /id="executionSandbox_providers_modal_gpu"[^>]*disabled|disabled[^>]*id="executionSandbox_providers_modal_gpu"/,
    );
  });
});

describe('Modal snapshotOnExecEnd row', () => {
  it('renders as a switch, disabled without the snapshot capability, with its help', () => {
    const id = 'executionSandbox_providers_modal_snapshotOnExecEnd';
    const html = render('modal', view({ name: 'modal' }, { snapshot: false }));
    expect(html).toContain('Snapshot after every command');
    expect(html).toMatch(new RegExp(`role="switch"[^>]*id="${id}"|id="${id}"[^>]*role="switch"`));
    const spec = SandboxProviderFields.modal?.snapshotOnExecEnd;
    if (!spec) throw new Error('snapshotOnExecEnd missing');
    expect(fieldDisabled(spec, { ...CAPS, snapshot: false })).toBe(true);
    expect(fieldDisabled(spec, CAPS)).toBe(false);
  });
});

describe('controls by kind', () => {
  it('an enum is a select, a boolean is a switch', () => {
    const html = render('agentcore', view({ name: 'agentcore' }));
    expect(html).toContain('ant-select');
    expect(html).toMatch(
      /role="switch"[^>]*id="executionSandbox_providers_agentcore_acceptUnfilteredEgress"|id="executionSandbox_providers_agentcore_acceptUnfilteredEgress"[^>]*role="switch"/,
    );
  });

  it('the unfiltered-egress switch is off by default and warns when on', () => {
    expect(render('fly-machines', undefined)).not.toContain('no cloud metadata deny floor');
    const providers = sandboxFormFromConfig(configGetFixture().executionSandbox).providers;
    const on = render('fly-machines', undefined, {
      providers: {
        ...providers,
        'fly-machines': { ...providers['fly-machines'], acceptUnfilteredEgress: 'true' },
      },
    });
    expect(on).toContain('no cloud metadata deny floor');
  });

  it('the AgentCore workspace mount warns that it is single-tenant once set', () => {
    const providers = sandboxFormFromConfig(configGetFixture().executionSandbox).providers;
    const html = render('agentcore', undefined, {
      providers: {
        ...providers,
        agentcore: { ...providers.agentcore, workspaceMount: 'efs|arn:a|arn:b|/workspace' },
      },
    });
    expect(html).toContain('Single-tenant only');
  });
});

describe('badges', () => {
  it('a not-offered provider with no egress control says all three', () => {
    const html = render(
      'fly-machines',
      view({ name: 'fly-machines', offered: false }, { egress: 'none' }),
    );
    expect(html).toContain('not live-verified');
    expect(html).toContain('not offered yet');
    expect(html).toContain('cannot enforce egress');
  });

  it('a live-verified, offered provider with egress control shows none', () => {
    const html = render('e2b', view({ name: 'e2b', liveVerified: true }));
    expect(html).not.toContain('not live-verified');
    expect(html).not.toContain('not offered yet');
    expect(html).not.toContain('cannot enforce egress');
  });
});
