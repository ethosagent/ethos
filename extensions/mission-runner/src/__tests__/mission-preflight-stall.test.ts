// Every condition that means a mission can never start or progress is a preflight check with a Fix
// line that names the exact key and value (owner requirement: missions are easy to set up).
import { describe, expect, it } from 'vitest';
import { type PreflightProbes, preflightMission } from '../preflight';
import type { MissionSetupSettings } from '../preflight-setup';
import { charterDoc, fakeProbes, OPEN_CONSTITUTION, yamlOf } from './fixtures';

const PINNED = `registry.example/check@sha256:${'a'.repeat(64)}`;
const GOOD: MissionSetupSettings = {
  verifier: { mode: 'required', personalities: [], image: PINNED },
  goalsInSandbox: true,
  sandboxProviders: ['docker', 'e2b'],
};

const charter = (over: Record<string, unknown> = {}) =>
  yamlOf(
    charterDoc({
      level: 2,
      workspace: { provider: 'docker' },
      grant: { git: { remote: '/srv/app.git', create: true } },
      ...over,
    }),
  );

const probes = (over: Partial<PreflightProbes> = {}) =>
  fakeProbes({
    setupSettings: async () => GOOD,
    gitRemoteExists: async () => true,
    initiativeSaved: async () => true,
    networkBlocked: async () => [],
    ...over,
  });

const run = (yaml: string, p: PreflightProbes = probes()) =>
  preflightMission({
    yaml,
    constitution: OPEN_CONSTITUTION,
    probes: p,
    environment: true,
    maxAvailableLevel: 4,
  });
const check = (r: Awaited<ReturnType<typeof run>>, id: string) => r.checks.find((c) => c.id === id);

describe('preflight: the setup that would stall a mission', () => {
  it('a fully set up level 2 mission passes every new check', async () => {
    const r = await run(charter({ initiatives: ['scan'] }));
    expect(r.ok, JSON.stringify(r.checks)).toBe(true);
    for (const id of [
      'initiative',
      'verifier_mode',
      'check_image',
      'workloads',
      'git_remote',
      'merge_path',
    ]) {
      expect(check(r, id)?.status, id).toBe('pass');
    }
  });

  it('initiative: a linked initiative that is not saved warns and says where to fix it', async () => {
    const r = await run(
      charter({ initiatives: ['scan'] }),
      probes({ initiativeSaved: async () => false }),
    );
    expect(check(r, 'initiative')).toMatchObject({
      status: 'warn',
      code: 'initiative_not_saved',
      fix: 'save initiative "scan" (ethos initiatives), or remove it from initiatives in the charter',
    });
    expect(r.ok).toBe(true);
  });

  it('verifier_mode: off fails at level 2 with the exact key and value; level 1 does not ask', async () => {
    const off: MissionSetupSettings = { ...GOOD, verifier: { ...GOOD.verifier, mode: 'off' } };
    const r = await run(charter(), probes({ setupSettings: async () => off }));
    expect(check(r, 'verifier_mode')).toMatchObject({
      status: 'fail',
      code: 'verifier_off',
      fix: 'set goals.verifier.mode: required and goals.verifier.personalities: engineer in config.yaml (other personalities are unaffected)',
    });
    expect(r.ok).toBe(false);
    const one = await run(charter({ level: 1 }), probes({ setupSettings: async () => off }));
    expect(check(one, 'verifier_mode')).toBeUndefined();
  });

  it('verifier_mode: a personalities list that leaves this personality out fails', async () => {
    const other: MissionSetupSettings = {
      ...GOOD,
      verifier: { ...GOOD.verifier, personalities: ['coder'] },
    };
    const r = await run(charter(), probes({ setupSettings: async () => other }));
    expect(check(r, 'verifier_mode')).toMatchObject({
      status: 'fail',
      code: 'verifier_personality',
      fix: 'add engineer to goals.verifier.personalities in config.yaml',
    });
  });

  it('workloads: a list without goals fails and names the key', async () => {
    const r = await run(
      charter(),
      probes({ setupSettings: async () => ({ ...GOOD, goalsInSandbox: false }) }),
    );
    expect(check(r, 'workloads')).toMatchObject({
      status: 'fail',
      code: 'workloads_lack_goals',
      fix: 'add goals to execution.sandbox.workloads in config.yaml (for example: goals,evals,jobs,chat)',
    });
  });

  it('sandbox_provider: an unregistered name fails and says which registered one to use', async () => {
    const r = await run(charter({ workspace: { provider: 'sandbox-docker' } }));
    expect(check(r, 'sandbox_provider')).toMatchObject({
      status: 'fail',
      code: 'sandbox_provider_unknown',
      fix: 'set workspace.provider to "docker" ("sandbox-docker" is not a registered sandbox provider)',
    });
    const other = await run(charter({ workspace: { provider: 'nope' } }));
    expect(check(other, 'sandbox_provider')?.fix).toBe(
      'set workspace.provider to one of: docker, e2b ("nope" is not a registered sandbox provider)',
    );
  });

  it('git_remote: a missing path fails unless grant.git.create is true', async () => {
    const missing = probes({ gitRemoteExists: async () => false });
    const fails = await run(charter({ grant: { git: { remote: '/srv/app.git' } } }), missing);
    expect(check(fails, 'git_remote')).toMatchObject({
      status: 'fail',
      code: 'git_remote_missing',
      fix: 'create the repository (git init --bare /srv/app.git), or set grant.git.create: true in the charter',
    });
    const creates = await run(charter(), missing);
    expect(check(creates, 'git_remote')?.status).toBe('pass');
    const url = await run(charter({ grant: { git: { remote: 'git@host:x/y.git' } } }), missing);
    expect(check(url, 'git_remote')).toBeUndefined();
  });

  it('merge_path: level 2 with no git or github grant fails', async () => {
    const r = await run(charter({ grant: {} }));
    expect(check(r, 'merge_path')).toMatchObject({
      status: 'fail',
      code: 'merge_path_missing',
      fix: 'add grant.git.remote (a repository path) or grant.github (org and repos) to the charter',
    });
    const one = await run(charter({ level: 1, grant: {} }));
    expect(check(one, 'merge_path')).toBeUndefined();
  });

  it('judge_family: a single-family judge warns at every level, never fails (verifier_unverifiable shows it live)', async () => {
    const single = probes({ hasCrossFamilyJudge: async () => false });
    const two = await run(charter(), single);
    expect(check(two, 'judge_family')).toMatchObject({
      status: 'warn',
      message:
        'no judge from a different model family; rubric items, if any, will be unverifiable, and the mission will show it while it runs',
      fix: 'add a judge from another model family to goals.verifier.judge.models in config.yaml (a modelRegistry alias, for example: goals.verifier.judge.models: gpt-review)',
    });
    expect(check(two, 'judge_family')).not.toHaveProperty('code');
    const one = await run(charter({ level: 1 }), single);
    expect(check(one, 'judge_family')?.status).toBe('warn');
  });

  it('check_image: an unpinned or missing image warns with the key and the form', async () => {
    const none: MissionSetupSettings = {
      ...GOOD,
      verifier: { ...GOOD.verifier, image: undefined },
    };
    const r = await run(charter(), probes({ setupSettings: async () => none }));
    expect(check(r, 'check_image')).toMatchObject({
      status: 'warn',
      code: 'check_image_unpinned',
      fix: 'set goals.verifier.image: <image>@sha256:<64 hex digest> in config.yaml',
    });
    expect(r.ok).toBe(true);
  });

  it('network: a granted host the personality policy blocks warns with the key', async () => {
    const r = await run(
      charter({
        grant: {
          git: { remote: '/srv/app.git', create: true },
          network: { allow: ['localhost:3000'] },
        },
      }),
      probes({ networkBlocked: async () => ['localhost:3000'] }),
    );
    expect(check(r, 'network')).toMatchObject({
      status: 'warn',
      code: 'network_blocked',
      // `allow_private_urls` is personality-wide: the fix says so (review 3, L6).
      fix: 'set safety.network.allow_private_urls: true in the engineer personality config.yaml (it applies to every turn of that personality, not only this mission), and list localhost:3000 under safety.network.allow if that list is set',
    });
  });

  it('a probe this host does not wire is skipped with a reason, never a pass', async () => {
    const bare = fakeProbes();
    delete bare.setupSettings;
    delete bare.gitRemoteExists;
    delete bare.initiativeSaved;
    const r = await run(charter({ initiatives: ['scan'] }), bare);
    for (const id of ['initiative', 'verifier_mode', 'workloads', 'git_remote']) {
      expect(check(r, id)?.status, id).toBe('skipped');
      expect(check(r, id)?.message, id).toBeTruthy();
    }
  });

  it('a probe that cannot tell (null) is skipped too', async () => {
    const r = await run(
      charter({ initiatives: ['scan'] }),
      probes({
        setupSettings: async () => null,
        gitRemoteExists: async () => null,
        initiativeSaved: async () => null,
      }),
    );
    for (const id of ['initiative', 'verifier_mode', 'workloads', 'git_remote']) {
      expect(check(r, id)?.status, id).toBe('skipped');
    }
  });

  it('think_ports: fails at level 1 and up when the host composed no planning, with the fix', async () => {
    const r = await run(charter({ level: 1 }), probes({ thinkPortsComposed: async () => false }));
    const c = check(r, 'think_ports');
    expect(c?.status).toBe('fail');
    expect(c?.code).toBe('think_ports_missing');
    expect(c?.fix).toContain('ethos serve');
    expect(r.ok).toBe(false);
  });

  it('think_ports: passes when composed, is skipped with a reason when unwired or unknown, absent at level 0', async () => {
    const pass = await run(charter(), probes({ thinkPortsComposed: async () => true }));
    expect(check(pass, 'think_ports')?.status).toBe('pass');
    const unwired = await run(charter(), probes());
    expect(check(unwired, 'think_ports')?.status).toBe('skipped');
    expect(check(unwired, 'think_ports')?.message).toBeTruthy();
    const unknown = await run(charter(), probes({ thinkPortsComposed: async () => null }));
    expect(check(unknown, 'think_ports')?.status).toBe('skipped');
    const level0 = await run(
      charter({ level: 0 }),
      probes({ thinkPortsComposed: async () => false }),
    );
    expect(check(level0, 'think_ports')).toBeUndefined();
  });

  it('a save (environment: false) runs none of them', async () => {
    const r = await preflightMission({
      yaml: charter(),
      constitution: OPEN_CONSTITUTION,
      probes: probes(),
      environment: false,
      maxAvailableLevel: 4,
    });
    expect(r.checks.map((c) => c.id)).toEqual(['schema', 'personality']);
  });
});
