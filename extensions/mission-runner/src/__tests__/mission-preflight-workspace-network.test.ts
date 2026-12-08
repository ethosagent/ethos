// `workspace.network` (G-MSN-WSNET, ADR 0017): a docker mission box is open by default. The preflight says so with
// `workspace_network_open` (a warning, never a failure), and warns with `workspace_network` only for an explicit
// `none`, whose cost is that npm and pip installs fail. Other providers have neither row.
import { describe, expect, it } from 'vitest';
import { type PreflightProbes, preflightMission } from '../preflight';
import { acceptanceWith, fakeProbes, OPEN_CONSTITUTION } from './fixtures';

const yamlWith = (workspace: Record<string, unknown>) =>
  acceptanceWith((d) => (d.workspace = workspace));
const run = (
  yaml: string,
  probes: PreflightProbes = fakeProbes(),
  defaultSandboxProvider?: string,
) =>
  preflightMission({
    yaml,
    constitution: OPEN_CONSTITUTION,
    probes,
    environment: true,
    maxAvailableLevel: 4,
    ...(defaultSandboxProvider !== undefined ? { defaultSandboxProvider } : {}),
  });
const check = (r: Awaited<ReturnType<typeof run>>, id: string) => r.checks.find((c) => c.id === id);
const docker = { provider: 'docker', coding_agent: 'ethos' };

describe('preflight: workspace_network_open', () => {
  it.each([
    ['absent (the default)', docker],
    ['explicit open', { ...docker, network: 'open' }],
  ])('warns for a docker box with network %s, and does not fail', async (_label, ws) => {
    const r = await run(yamlWith(ws));
    const c = check(r, 'workspace_network_open');
    expect(c).toMatchObject({ status: 'warn', code: 'workspace_network_open' });
    expect(c?.message).toContain('internet');
    expect(c?.message).toContain('metadata');
    expect(c?.message).toContain('laptop');
    expect(c?.fix).toContain('workspace.network: none');
    expect(check(r, 'workspace_network')).toBeUndefined();
    expect(r.checks.filter((x) => x.id.startsWith('workspace_network'))).toHaveLength(1);
  });

  it('uses the default sandbox provider when the charter names none', async () => {
    const r = await run(yamlWith({ coding_agent: 'ethos' }), fakeProbes(), 'docker');
    expect(check(r, 'workspace_network_open')).toMatchObject({ status: 'warn' });
  });
});

describe('preflight: workspace_network', () => {
  it('warns for an explicit none: package installs fail, and the fix names the owner-only key', async () => {
    const r = await run(yamlWith({ ...docker, network: 'none' }));
    const c = check(r, 'workspace_network');
    expect(c).toMatchObject({ status: 'warn', code: 'workspace_network' });
    expect(c?.message).toContain('no network');
    expect(c?.message).toContain('npm');
    expect(c?.message).toContain('pip');
    expect(c?.fix).toContain('workspace.network: open');
    expect(check(r, 'workspace_network_open')).toBeUndefined();
    expect(r.ok).toBe(true);
  });
});

describe('preflight: a restriction closes an open box (review M1)', () => {
  const restricted = (r: 'ceiling' | 'personality' | undefined): PreflightProbes => ({
    ...fakeProbes(),
    networkRestriction: async () => r,
  });

  it.each([
    ['ceiling', 'egress ceiling'],
    ['personality', 'safety.network'],
  ] as const)(
    'an open charter restricted by the %s says the box has no network',
    async (why, text) => {
      const r = await run(yamlWith(docker), restricted(why));
      const c = check(r, 'workspace_network');
      expect(c).toMatchObject({ status: 'warn', code: 'workspace_network' });
      expect(c?.message).toContain('has no network because');
      expect(c?.message).toContain(text);
      expect(c?.message).toContain('package installs fail');
      expect(c?.fix).toContain('takes effect when the box next starts');
      expect(check(r, 'workspace_network_open')).toBeUndefined();
      expect(r.ok).toBe(true);
    },
  );

  it('an explicit none keeps its own wording even when a restriction applies', async () => {
    const r = await run(yamlWith({ ...docker, network: 'none' }), restricted('ceiling'));
    expect(check(r, 'workspace_network')?.message).toContain('no network: package installs');
  });

  it('no restriction keeps the open warning', async () => {
    const r = await run(yamlWith(docker), restricted(undefined));
    expect(check(r, 'workspace_network_open')).toMatchObject({ status: 'warn' });
  });
});

describe('preflight: no network rows off docker', () => {
  it.each(['e2b', 'daytona', 'local'])('adds none for provider %s', async (provider) => {
    const r = await run(yamlWith({ provider, coding_agent: 'ethos' }));
    expect(r.checks.map((c) => c.id)).not.toContain('workspace_network');
    expect(r.checks.map((c) => c.id)).not.toContain('workspace_network_open');
  });

  it('adds none when no provider is named and none is the default', async () => {
    const r = await run(yamlWith({ coding_agent: 'ethos' }));
    expect(r.checks.map((c) => c.id)).not.toContain('workspace_network_open');
  });

  it('adds none without environment checks', async () => {
    const r = await preflightMission({
      yaml: yamlWith(docker),
      constitution: OPEN_CONSTITUTION,
      probes: fakeProbes(),
      environment: false,
      maxAvailableLevel: 4,
    });
    expect(r.checks.map((c) => c.id)).not.toContain('workspace_network_open');
  });
});
