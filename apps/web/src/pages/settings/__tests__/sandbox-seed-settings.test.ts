import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { SETTING_APPLIES } from '../lib/applies';
import {
  buildSandboxPatch,
  type SandboxProviderView,
  sandboxControlState,
  sandboxFormFromConfig,
  sandboxMetricsRows,
} from '../lib/sandbox';
import { SETTINGS_INDEX } from '../lib/settings-index';
import { configGetFixture } from './config-get-fixture';

// Plan 08-sandbox-providers Tasks 1.3, 1.4 and 1.6 in Settings -> Execution -> Sandbox: a row per
// workloads and seed key with a gateway-restart badge, a write-only clone token, the reuse
// toggle disabled for a provider that cannot snapshot, and the per-provider ledger metrics.

const ROWS = {
  'execution.sandbox.workloads': 'executionSandbox.workloads',
  'execution.sandbox.seed.git.url': 'executionSandbox.seed.url',
  'execution.sandbox.seed.git.ref': 'executionSandbox.seed.ref',
  'execution.sandbox.seed.git.depth': 'executionSandbox.seed.depth',
  'execution.sandbox.seed.git.tokenSecret': 'executionSandbox.seed.tokenSecret',
  'execution.sandbox.seed.reuseSnapshot': 'executionSandbox.seed.reuseSnapshot',
} as const;

const panes = ['execution-sandbox.tsx', 'execution-sandbox-seed.tsx']
  .map((f) => readFileSync(join(import.meta.dirname, '..', 'panes', f), 'utf8'))
  .join('\n');
const seedPane = readFileSync(
  join(import.meta.dirname, '..', 'panes', 'execution-sandbox-seed.tsx'),
  'utf8',
);

describe('every workloads and seed key has a Settings row and a control', () => {
  it.each(Object.entries(ROWS))('%s', (key, formName) => {
    const row = SETTINGS_INDEX.find((e) => e.key === key);
    expect(row, `no settings-index row for ${key}`).toMatchObject({
      formName,
      category: 'execution',
      section: 'sandbox',
      saves: 'page',
    });
    const segments = formName.split('.').map((s) => `'${s}'`);
    expect(panes, `no control for ${key}`).toContain(`name={[${segments.join(', ')}]}`);
    expect(SETTING_APPLIES[formName]).toBe('gateway-restart');
  });

  it('the seed section and the metrics are rendered from the sandbox pane', () => {
    const parent = readFileSync(
      join(import.meta.dirname, '..', 'panes', 'execution-sandbox.tsx'),
      'utf8',
    );
    expect(parent).toContain('<SeedSection');
    expect(parent).toContain('<SandboxMetrics');
  });

  it('workloads is a multi-select', () => {
    expect(panes).toMatch(
      /name=\{\['executionSandbox', 'workloads'\]\}[\s\S]{0,200}mode="multiple"/,
    );
  });

  it('states the seed snapshot limitation', () => {
    expect(seedPane).toContain('E2B seed snapshots never expire on the provider side');
  });
});

describe('workloads and seed form round trip', () => {
  const read = () => ({
    ...configGetFixture().executionSandbox,
    workloads: ['goals' as const, 'chat' as const],
    seed: {
      url: 'https://github.com/acme/app.git',
      ref: 'main',
      depth: 1,
      tokenSecretPreview: 'ghp…1234',
      reuseSnapshot: true,
    },
  });

  it('an untouched default form writes no workloads or seed lines', () => {
    const patch = buildSandboxPatch(sandboxFormFromConfig(configGetFixture().executionSandbox));
    expect(patch.workloads).toBeNull();
    expect(patch.seed).toEqual({
      url: null,
      ref: null,
      depth: null,
      tokenSecret: '',
      reuseSnapshot: null,
    });
  });

  it('keeps a narrowed workload list, and the stored token blank (kept), never the preview', () => {
    const patch = buildSandboxPatch(sandboxFormFromConfig(read()));
    expect(patch.workloads).toEqual(['goals', 'chat']);
    expect(patch.seed).toMatchObject({ url: 'https://github.com/acme/app.git', tokenSecret: '' });
    expect(JSON.stringify(patch)).not.toContain('ghp…1234');
  });

  it('a typed token replaces it, null removes it; non-default ref/depth/reuse are sent', () => {
    const form = sandboxFormFromConfig(read());
    const typed = buildSandboxPatch({
      ...form,
      seed: { ...form.seed, tokenSecret: 'ghp_new', ref: 'dev', depth: 10, reuseSnapshot: false },
    });
    expect(typed.seed).toEqual({
      url: 'https://github.com/acme/app.git',
      ref: 'dev',
      depth: 10,
      tokenSecret: 'ghp_new',
      reuseSnapshot: false,
    });
    const removed = buildSandboxPatch({ ...form, seed: { ...form.seed, tokenSecret: null } });
    expect(removed.seed?.tokenSecret).toBeNull();
  });

  it('the token is a password input whose placeholder is the preview', () => {
    expect(seedPane).toContain('Input.Password');
    expect(seedPane).toContain('autoComplete="new-password"');
    expect(seedPane).toContain('placeholder={preview');
    expect(seedPane).not.toMatch(/value=\{[^}]*[Pp]review/);
  });
});

const METRICS = {
  workspaces: 3,
  restores: 4,
  restoreP50Ms: 1200,
  restoreP95Ms: 4800,
  pauseRefusals: 1,
  downgrades: 2,
  seedSnapshots: 5,
};

const providerBase = (
  over: Partial<SandboxProviderView['capabilities']>,
): Omit<SandboxProviderView, 'declared' | 'trusted' | 'probed'> => ({
  name: 'x',
  available: true,
  source: 'builtin',
  offered: true,
  liveVerified: true,
  metrics: METRICS,
  capabilities: {
    provider: 'x',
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
    regions: 'unpinnable',
    selfHosted: false,
    maxSessionMs: null,
    idleBackstop: 'pause',
    credentialProxy: false,
    ...over,
  },
});
const provider = (over: Partial<SandboxProviderView['capabilities']>): SandboxProviderView => {
  const v = providerBase(over);
  return { ...v, trusted: true, probed: false, declared: v.capabilities };
};

describe('the reuse toggle follows the snapshot capability', () => {
  it('is enabled for a provider that can snapshot and hibernate', () => {
    expect(sandboxControlState(provider({})).seedReuseDisabled).toBe(false);
  });
  it.each([[{ snapshot: false }], [{ hibernate: 'none' as const }]])('is disabled for %j', (over) =>
    expect(sandboxControlState(provider(over)).seedReuseDisabled).toBe(true),
  );
  it('is enabled when no provider is chosen', () => {
    expect(sandboxControlState(undefined).seedReuseDisabled).toBe(false);
  });
  it('the pane wires the toggle to it', () => {
    expect(seedPane).toContain('disabled={reuseDisabled}');
  });
});

describe('provider metrics rows (Task 1.6)', () => {
  it('formats one row per provider, with a dash for a provider that never restored', () => {
    const rows = sandboxMetricsRows([
      { ...provider({}), name: 'e2b' },
      {
        ...provider({}),
        name: 'fake',
        metrics: { ...METRICS, restores: 0, restoreP50Ms: null, restoreP95Ms: null },
      },
    ]);
    expect(rows).toEqual([
      {
        name: 'e2b',
        workspaces: 3,
        restore: '1.2 s / 4.8 s (4)',
        pauseRefusals: 1,
        downgrades: 2,
        seedSnapshots: 5,
      },
      {
        name: 'fake',
        workspaces: 3,
        restore: '—',
        pauseRefusals: 1,
        downgrades: 2,
        seedSnapshots: 5,
      },
    ]);
  });
});
