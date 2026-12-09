// `workspace.folder` (G-MSN-WSFOLDER): the preflight reports the host vet as `workspace_folder`
// (a FAIL with a Fix line, never a throw) and always adds the `workspace_folder_live` warning that
// names what a live folder risks. The vet itself is wiring's `vetWorkspaceFolder`; here it is a probe.
import { describe, expect, it } from 'vitest';
import { parseCharter } from '../charter';
import { type PreflightProbes, preflightMission } from '../preflight';
import { acceptanceWith, fakeProbes, OPEN_CONSTITUTION } from './fixtures';

const FOLDER = '~/ethos-work/auth-flow';
const yamlWith = (workspace: Record<string, unknown>) =>
  acceptanceWith((d) => (d.workspace = workspace));
const run = (yaml: string, probes: PreflightProbes = fakeProbes(), environment = true) =>
  preflightMission({
    yaml,
    constitution: OPEN_CONSTITUTION,
    probes,
    environment,
    maxAvailableLevel: 4,
  });
const check = (r: Awaited<ReturnType<typeof run>>, id: string) => r.checks.find((c) => c.id === id);
const docker = { provider: 'docker', coding_agent: 'ethos', folder: FOLDER };

describe('charter: workspace.folder', () => {
  it('is optional, and a string when given', () => {
    const none = parseCharter(yamlWith({ provider: 'docker', coding_agent: 'ethos' }));
    expect(none.ok && none.charter.workspace?.folder).toBeUndefined();
    const some = parseCharter(yamlWith(docker));
    expect(some.ok && some.charter.workspace?.folder).toBe(FOLDER);
    expect(parseCharter(yamlWith({ ...docker, folder: '' })).ok).toBe(false);
    expect(parseCharter(yamlWith({ ...docker, folder: 7 })).ok).toBe(false);
  });
});

describe('preflight: workspace_folder', () => {
  it('adds no workspace check for a charter without a folder', async () => {
    const r = await run(yamlWith({ provider: 'docker', coding_agent: 'ethos' }));
    expect(r.checks.map((c) => c.id)).not.toContain('workspace_folder');
    expect(r.checks.map((c) => c.id)).not.toContain('workspace_folder_live');
  });

  it('passes when the host vet accepts, and always warns that the folder is live', async () => {
    const asked: unknown[] = [];
    const probes = fakeProbes({
      workspaceFolder: async (folder: string, o: { missionId: string; gitRemote?: string }) => {
        asked.push([folder, o.missionId]);
        return { ok: true as const };
      },
    });
    const r = await run(yamlWith(docker), probes);
    expect(check(r, 'workspace_folder')).toMatchObject({ status: 'pass' });
    const live = check(r, 'workspace_folder_live');
    expect(live).toMatchObject({ status: 'warn', code: 'workspace_folder_live' });
    for (const word of ['IDE', 'git', 'direnv', 'npm']) expect(live?.message).toContain(word);
    expect(live?.fix).toContain('clone');
    expect(asked).toHaveLength(1);
    expect(r.ok).toBe(true);
  });

  it('fails with the vet code and its fix when the vet refuses', async () => {
    const probes = fakeProbes({
      workspaceFolder: async () => ({
        ok: false as const,
        code: 'workspace_folder_symlink',
        message: '/x is a symlink',
        fix: 'give the real path, with no symlink in it',
      }),
    });
    const r = await run(yamlWith(docker), probes);
    expect(check(r, 'workspace_folder')).toMatchObject({
      status: 'fail',
      code: 'workspace_folder_symlink',
      message: '/x is a symlink',
      fix: 'give the real path, with no symlink in it',
    });
    expect(r.ok).toBe(false);
  });

  it('fails when the sandbox provider is not the docker box provider (the folder would not be mounted)', async () => {
    const r = await run(yamlWith({ ...docker, provider: 'e2b' }), fakeProbes());
    expect(check(r, 'workspace_folder')).toMatchObject({
      status: 'fail',
      code: 'workspace_folder_provider',
    });
  });

  it('is skipped, never passed, when the host wires no vet or cannot tell', async () => {
    const unwired = await run(yamlWith(docker), fakeProbes());
    expect(check(unwired, 'workspace_folder')?.status).toBe('skipped');
    const unsure = await run(yamlWith(docker), fakeProbes({ workspaceFolder: async () => null }));
    expect(check(unsure, 'workspace_folder')?.status).toBe('skipped');
  });

  it('a throwing vet is a failed check, not an aborted preflight', async () => {
    const r = await run(
      yamlWith(docker),
      fakeProbes({
        workspaceFolder: async () => {
          throw new Error('boom');
        },
      }),
    );
    expect(check(r, 'workspace_folder')).toMatchObject({
      status: 'fail',
      code: 'environment_probe_failed',
    });
  });

  it('a save (environment: false) does not run the vet', async () => {
    const r = await run(yamlWith(docker), fakeProbes(), false);
    expect(r.checks.map((c) => c.id)).not.toContain('workspace_folder');
  });
});
