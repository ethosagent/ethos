import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { SandboxProviderFields } from '@ethosagent/web-contracts';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { SETTING_APPLIES } from '../lib/applies';
import {
  buildSandboxPatch,
  SANDBOX_FORM_DEFAULTS,
  type SandboxProviderView,
  sandboxControlState,
  sandboxFormFromConfig,
} from '../lib/sandbox';
import { SETTINGS_INDEX } from '../lib/settings-index';
import { SETTINGS_CATEGORIES } from '../lib/taxonomy';
import { configGetFixture } from './config-get-fixture';

// Plan 08-sandbox-providers Task 0.10. Every Wave 0 key is readable and editable in Settings:
// a row per key, an applies badge per row, and a save path that never carries a raw secret.
// `renderToStaticMarkup`/createElement because the vitest glob runs `.test.ts` only.

const WAVE0_KEYS = [
  'execution.remote',
  'execution.sandbox.provider',
  'execution.sandbox.idleMinutes',
  'execution.sandbox.backstopExtraMinutes',
  'execution.sandbox.retainHours',
  'execution.sandbox.snapshotTtlHours',
  'execution.sandbox.maxCostUsd',
  'execution.sandbox.egress.allow',
  'execution.sandbox.region',
  'execution.sandbox.template',
  'execution.sandbox.cpu',
  'execution.sandbox.memoryMb',
  'execution.sandbox.env.<NAME>',
] as const;

const FORM_NAME: Record<string, string | undefined> = {
  'execution.remote': 'executionSandbox.remote',
  'execution.sandbox.provider': 'executionSandbox.provider',
  'execution.sandbox.idleMinutes': 'executionSandbox.idleMinutes',
  'execution.sandbox.backstopExtraMinutes': 'executionSandbox.backstopExtraMinutes',
  'execution.sandbox.retainHours': 'executionSandbox.retainHours',
  'execution.sandbox.snapshotTtlHours': 'executionSandbox.snapshotTtlHours',
  'execution.sandbox.maxCostUsd': 'executionSandbox.maxCostUsd',
  'execution.sandbox.egress.allow': 'executionSandbox.egressAllow',
  'execution.sandbox.region': 'executionSandbox.region',
  'execution.sandbox.template': 'executionSandbox.template',
  'execution.sandbox.cpu': 'executionSandbox.cpu',
  'execution.sandbox.memoryMb': 'executionSandbox.memoryMb',
  'execution.sandbox.env.<NAME>': 'executionSandbox.env.<NAME>',
};

const pane = readFileSync(
  join(import.meta.dirname, '..', 'panes', 'execution-sandbox.tsx'),
  'utf8',
);
const personalityTab = readFileSync(
  join(import.meta.dirname, '..', '..', '..', 'components', 'personality', 'ExecutionTab.tsx'),
  'utf8',
);

const selectSource = readFileSync(
  join(
    import.meta.dirname,
    '..',
    '..',
    '..',
    'components',
    'personality',
    'SandboxProviderSelect.tsx',
  ),
  'utf8',
);

describe('every Wave 0 sandbox key has a Settings row', () => {
  it.each(WAVE0_KEYS)('%s', (key) => {
    const row = SETTINGS_INDEX.find((e) => e.key === key);
    expect(row, `no settings-index row for ${key}`).toBeDefined();
    expect(row?.category).toBe('execution');
    expect(row?.section).toBe('sandbox');
    const formName = FORM_NAME[key];
    expect(row?.formName).toBe(formName);
    expect(row?.stateBacked).toBeUndefined();
    const segments = (formName ?? '').split('.').map((s) => (s === '<NAME>' ? 'name' : `'${s}'`));
    expect(pane, `no control for ${key}`).toContain(`name={[${segments.join(', ')}]}`);
  });

  it('puts the per-personality key on the personality Execution tab and a Settings row', () => {
    expect(personalityTab).toContain('<SandboxProviderSelect id={id} />');
    expect(selectSource).toContain('executionSandbox: { for: { [id]:');
    expect(SETTINGS_INDEX.filter((e) => e.key?.startsWith('execution.sandbox.for.'))).toEqual([
      expect.objectContaining({ key: 'execution.sandbox.for.<id>', saves: 'page' }),
    ]);
  });

  it('has no sandbox index row beyond the Wave 0, provider (1.2, 2.x), seed (1.3) and workloads (1.4) keys', () => {
    const keys = SETTINGS_INDEX.filter((e) => e.section === 'sandbox').map((e) => e.key);
    const e2b = Object.entries(SandboxProviderFields).flatMap(([p, fields]) =>
      Object.keys(fields).map((f) => `execution.sandbox.providers.${p}.${f}`),
    );
    const wave1 = [
      'execution.sandbox.workloads',
      ...['url', 'ref', 'depth', 'tokenSecret'].map((f) => `execution.sandbox.seed.git.${f}`),
      'execution.sandbox.seed.reuseSnapshot',
      'execution.sandbox.activity.bufferLines',
      'execution.sandbox.trustedPlugins',
      // FIX B: the execution-backend trust list sits beside it, in the same trust rows.
      'execution.trustedExecutionPlugins',
      'execution.sandbox.probe',
      'execution.sandbox.providers.<pluginId>/<name>.<key>',
      // Wave 4: the credential proxy, one row group per env binding.
      ...['enabled', 'hosts', 'header', 'prefix'].map((f) => `execution.sandbox.proxy.<NAME>.${f}`),
      // The per-personality pin, one generic row like env's <NAME>.
      'execution.sandbox.for.<id>',
    ];
    expect(keys.sort()).toEqual([...WAVE0_KEYS, ...e2b, ...wave1].sort());
  });

  it('adds the section to Execution', () => {
    const execution = SETTINGS_CATEGORIES.find((c) => c.slug === 'execution');
    expect(execution?.sections.map((s) => s.slug)).toContain('sandbox');
  });
});

describe('when a sandbox save takes effect (S15)', () => {
  it.each([
    'executionSandbox.idleMinutes',
    'executionSandbox.backstopExtraMinutes',
    'executionSandbox.retainHours',
    'executionSandbox.snapshotTtlHours',
    'executionSandbox.maxCostUsd',
    'executionSandbox.activity.bufferLines',
  ])('%s is a live policy key', (name) => {
    expect(SETTING_APPLIES[name]).toBe('live');
  });

  it.each([
    'executionSandbox.remote',
    'executionSandbox.provider',
    'executionSandbox.egressAllow',
    'executionSandbox.region',
    'executionSandbox.template',
    'executionSandbox.cpu',
    'executionSandbox.memoryMb',
    'executionSandbox.env.<NAME>',
    'executionSandbox.for.<id>',
  ])('%s is a routing key applied at gateway restart', (name) => {
    expect(SETTING_APPLIES[name]).toBe('gateway-restart');
  });
});

const CAPS: SandboxProviderView['capabilities'] = {
  provider: 'x',
  hibernate: 'filesystem',
  resumeIdentity: 'same',
  snapshotTtlMs: null,
  snapshot: false,
  egress: 'cidr+domain',
  egressLive: false,
  stdin: true,
  ports: 'none',
  fork: false,
  gpu: false,
  regions: ['us', 'eu'],
  selfHosted: false,
  maxSessionMs: null,
  idleBackstop: 'pause',
  credentialProxy: false,
};
const viewBase = (
  c: Partial<typeof CAPS>,
): Omit<SandboxProviderView, 'declared' | 'trusted' | 'probed'> => ({
  name: 'x',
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
  capabilities: { ...CAPS, ...c },
});
const view = (c: Partial<typeof CAPS>): SandboxProviderView => {
  const v = viewBase(c);
  return { ...v, trusted: true, probed: false, declared: v.capabilities };
};

describe('controls the selected provider cannot honour are disabled', () => {
  it('enables everything with no provider chosen', () => {
    expect(sandboxControlState(undefined)).toEqual({
      regionDisabled: false,
      backstopDisabled: false,
      egressUnhonoured: false,
      seedReuseDisabled: false,
    });
  });

  it('disables region for an unpinnable provider', () => {
    expect(sandboxControlState(view({ regions: 'unpinnable' })).regionDisabled).toBe(true);
    expect(sandboxControlState(view({ regions: ['us'] })).regionDisabled).toBe(false);
  });

  it('disables the backstop when the provider has none', () => {
    expect(sandboxControlState(view({ idleBackstop: 'none' })).backstopDisabled).toBe(true);
    expect(sandboxControlState(view({ idleBackstop: 'stop' })).backstopDisabled).toBe(false);
  });

  it('warns when the egress flag cannot carry hostnames', () => {
    for (const egress of ['none', 'onoff', 'cidr'] as const) {
      expect(sandboxControlState(view({ egress })).egressUnhonoured).toBe(true);
    }
    for (const egress of ['domain', 'cidr+domain'] as const) {
      expect(sandboxControlState(view({ egress })).egressUnhonoured).toBe(false);
    }
  });
});

describe('the form defaults match the config parser', () => {
  it('pins SANDBOX_FORM_DEFAULTS to SANDBOX_DEFAULTS in packages/config (read as source text)', () => {
    const source = readFileSync(
      join(
        import.meta.dirname,
        '..',
        '..',
        '..',
        '..',
        '..',
        '..',
        'packages',
        'config',
        'src',
        'builders',
        'sandbox.ts',
      ),
      'utf8',
    );
    const block =
      /export const SANDBOX_DEFAULTS = \{([\s\S]*?)\} as const;/.exec(source)?.[1] ?? '';
    for (const [key, value] of Object.entries(SANDBOX_FORM_DEFAULTS)) {
      expect(block, key).toMatch(new RegExp(`${key}: ${value}\\b`));
    }
  });
});

describe('the sandbox block on the save path', () => {
  const read = () => configGetFixture().executionSandbox;

  it('an untouched form saves every default as null and keeps every env value', () => {
    const form = sandboxFormFromConfig({ ...read(), envPreviews: { GITHUB_TOKEN: 'ghp…1234' } });
    expect(buildSandboxPatch(form)).toEqual({
      trustedPlugins: null,
      probe: null,
      remote: null,
      provider: null,
      idleMinutes: null,
      backstopExtraMinutes: null,
      retainHours: null,
      snapshotTtlHours: null,
      maxCostUsd: null,
      egressAllow: null,
      region: null,
      template: null,
      cpu: null,
      memoryMb: null,
      env: { GITHUB_TOKEN: '' },
      // Every binding has a proxy entry; an untouched one saves every default as null.
      proxy: { GITHUB_TOKEN: { enabled: null, hosts: null, header: null, prefix: null } },
      // Every provider block: secrets blank (keep), plain fields null (unset).
      providers: Object.fromEntries(
        Object.entries(SandboxProviderFields).map(([name, fields]) => [
          name,
          Object.fromEntries(
            Object.entries(fields).map(([f, spec]) => [f, spec.secret ? '' : null]),
          ),
        ]),
      ),
      workloads: null,
      activity: { bufferLines: null },
      seed: { url: null, ref: null, depth: null, tokenSecret: '', reuseSnapshot: null },
    });
  });

  it('sends the pins the form holds; not pinned removes the key', () => {
    const form = sandboxFormFromConfig({ ...read(), for: { researcher: 'e2b' } });
    expect(buildSandboxPatch(form).for).toEqual({ researcher: 'e2b' });
    expect(buildSandboxPatch({ ...form, for: { researcher: '' } }).for).toEqual({
      researcher: null,
    });
  });

  it('carries non-default values, a typed env value and an explicit removal', () => {
    const form = sandboxFormFromConfig({
      ...read(),
      envPreviews: { A: 'a…aaaa', B: 'b…bbbb' },
    });
    const patch = buildSandboxPatch({
      ...form,
      remote: 'sandbox',
      provider: 'e2b',
      idleMinutes: 10,
      maxCostUsd: 3,
      egressAllow: ['github.com'],
      region: 'us-east-1',
      env: { A: 'new-value', B: null, C: 'added' },
    });
    expect(patch).toMatchObject({
      remote: 'sandbox',
      provider: 'e2b',
      idleMinutes: 10,
      maxCostUsd: 3,
      egressAllow: ['github.com'],
      region: 'us-east-1',
      env: { A: 'new-value', B: null, C: 'added' },
    });
  });
});

describe('the env value field is write-only', () => {
  it('is a password input that never holds the stored value', () => {
    expect(pane).toContain('Input.Password');
    expect(pane).toContain('autoComplete="new-password"');
    expect(pane).not.toMatch(/value=\{[^}]*Preview/);
  });
});

describe('the personality Execution tab provider select', () => {
  it('renders a select whose not-pinned option clears the pin', async () => {
    const { SandboxProviderSelectView, personalityProviderPatch } = await import(
      '../../../components/personality/SandboxProviderSelect'
    );
    expect(personalityProviderPatch('researcher', 'e2b')).toEqual({
      executionSandbox: { for: { researcher: 'e2b' } },
    });
    expect(personalityProviderPatch('researcher', '')).toEqual({
      executionSandbox: { for: { researcher: null } },
    });
    const html = renderToStaticMarkup(
      createElement(SandboxProviderSelectView, {
        value: '',
        providers: [view({})],
        onChange: () => undefined,
      }),
    );
    expect(html).toContain('Cloud sandbox provider');
    expect(html).toContain('not pinned');
  });
});
