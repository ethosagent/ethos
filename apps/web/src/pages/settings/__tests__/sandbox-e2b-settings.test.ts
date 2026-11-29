import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Form } from 'antd';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { SETTING_APPLIES } from '../lib/applies';
import {
  buildSandboxPatch,
  type SandboxProviderView,
  sandboxControlState,
  sandboxFormFromConfig,
} from '../lib/sandbox';
import { SETTINGS_INDEX } from '../lib/settings-index';
import { ProviderSection } from '../panes/execution-sandbox-provider';
import { configGetFixture } from './config-get-fixture';

// Plan 08-sandbox-providers Task 1.2: the E2B keys in Settings -> Execution -> Sandbox. A row
// per key, gateway-restart badges, a write-only key, and the region control following E2B's
// declared capability (`regions: 'unpinnable'` until a domain is saved, then 'operator').

const E2B_ROWS = {
  'execution.sandbox.providers.e2b.apiKey': 'executionSandbox.providers.e2b.apiKey',
  'execution.sandbox.providers.e2b.domain': 'executionSandbox.providers.e2b.domain',
  'execution.sandbox.providers.e2b.template': 'executionSandbox.providers.e2b.template',
} as const;

const pane = readFileSync(
  join(import.meta.dirname, '..', 'panes', 'execution-sandbox-provider.tsx'),
  'utf8',
);
const render = (values: unknown) =>
  renderToStaticMarkup(
    createElement(
      Form,
      { initialValues: { executionSandbox: values } },
      createElement(ProviderSection, { provider: 'e2b', available: undefined }),
    ),
  );

describe('every E2B key has a Settings row and a control', () => {
  it.each(Object.entries(E2B_ROWS))('%s', (key, formName) => {
    const row = SETTINGS_INDEX.find((e) => e.key === key);
    expect(row, `no settings-index row for ${key}`).toMatchObject({
      formName,
      category: 'execution',
      section: 'sandbox',
      saves: 'page',
    });
    const html = render(sandboxFormFromConfig(configGetFixture().executionSandbox));
    expect(html, `no control for ${key}`).toContain(`id="${formName.replaceAll('.', '_')}"`);
    expect(SETTING_APPLIES[formName]).toBe('gateway-restart');
  });

  it('is rendered from the sandbox pane', () => {
    const parent = readFileSync(
      join(import.meta.dirname, '..', 'panes', 'execution-sandbox.tsx'),
      'utf8',
    );
    expect(parent).toContain('<ProviderSection');
  });
});

describe('the E2B key is write-only', () => {
  const read = () => ({
    ...configGetFixture().executionSandbox,
    providers: { e2b: { domain: 'e2b.eu.example', template: null } },
    providerPreviews: { e2b: { apiKey: 'e2b…1234' } },
  });

  it('is a password input whose placeholder is the preview, never the value', () => {
    expect(pane).toContain('Input.Password');
    expect(pane).toContain('autoComplete="new-password"');
    expect(pane).toContain('placeholder={preview');
    expect(pane).not.toMatch(/value=\{[^}]*[Pp]review/);
    const html = render(sandboxFormFromConfig(read()));
    expect(html).toMatch(
      /type="password"[^>]*id="executionSandbox_providers_e2b_apiKey"|id="executionSandbox_providers_e2b_apiKey"[^>]*type="password"/,
    );
    expect(html).not.toContain('e2b…1234');
  });

  it('an untouched form keeps the stored key (blank) and never sends the preview', () => {
    const patch = buildSandboxPatch(sandboxFormFromConfig(read()));
    expect(patch.providers?.e2b).toEqual({ apiKey: '', domain: 'e2b.eu.example', template: null });
    expect(JSON.stringify(patch)).not.toContain('e2b…1234');
  });

  it('a typed key replaces it, null removes it, blank fields clear', () => {
    const form = sandboxFormFromConfig(read());
    const typed = buildSandboxPatch({
      ...form,
      providers: { e2b: { ...form.providers.e2b, apiKey: 'e2b_new', domain: '', template: 't' } },
    });
    expect(typed.providers?.e2b).toEqual({ apiKey: 'e2b_new', domain: null, template: 't' });
    const removed = buildSandboxPatch({
      ...form,
      providers: { e2b: { ...form.providers.e2b, apiKey: null } },
    });
    expect(removed.providers?.e2b?.apiKey).toBeNull();
  });
});

describe('the region control follows E2B’s declared capability', () => {
  // E2B's declared values (`e2bCapabilities`, extensions/execution-e2b/src/map.ts).
  const e2bBase = (
    regions: 'unpinnable' | 'operator',
  ): Omit<SandboxProviderView, 'declared' | 'trusted' | 'probed'> => ({
    name: 'e2b',
    available: true,
    source: 'builtin',
    offered: true,
    liveVerified: true,
    metrics: {
      workspaces: 0,
      restores: 0,
      restoreP50Ms: null,
      restoreP95Ms: null,
      pauseRefusals: 0,
      downgrades: 0,
      seedSnapshots: 0,
    },
    capabilities: {
      provider: 'e2b',
      hibernate: 'memory',
      resumeIdentity: 'same',
      snapshotTtlMs: null,
      snapshot: true,
      egress: 'cidr+domain',
      egressLive: false,
      stdin: true,
      ports: 'none',
      fork: false,
      gpu: false,
      regions,
      selfHosted: regions === 'operator',
      maxSessionMs: 86_400_000,
      idleBackstop: 'pause',
      credentialProxy: false,
    },
  });
  const e2b = (regions: 'unpinnable' | 'operator'): SandboxProviderView => {
    const v = e2bBase(regions);
    return { ...v, trusted: true, probed: false, declared: v.capabilities };
  };

  it('is disabled without a domain and enabled once a domain is saved', () => {
    expect(sandboxControlState(e2b('unpinnable')).regionDisabled).toBe(true);
    expect(sandboxControlState(e2b('operator')).regionDisabled).toBe(false);
  });

  it('E2B can carry hostnames and has a backstop, so neither is disabled', () => {
    const s = sandboxControlState(e2b('unpinnable'));
    expect([s.egressUnhonoured, s.backstopDisabled]).toEqual([false, false]);
  });
});
