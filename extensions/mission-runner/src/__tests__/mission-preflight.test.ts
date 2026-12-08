import { describe, expect, it } from 'vitest';
import { parseCharter } from '../charter';
import { type PreflightProbes, preflightMission } from '../preflight';
import {
  acceptanceWith,
  acceptanceYaml,
  charterDoc,
  fakeProbes,
  makeService,
  OPEN_CONSTITUTION,
  OWNER,
  yamlOf,
} from './fixtures';

const run = (yaml: string, probes: PreflightProbes = fakeProbes(), environment = true) =>
  preflightMission({
    yaml,
    constitution: OPEN_CONSTITUTION,
    probes,
    environment,
    maxAvailableLevel: 4,
  });
const status = (r: Awaited<ReturnType<typeof run>>, id: string) =>
  r.checks.find((c) => c.id === id)?.status;

describe('preflightMission', () => {
  it('all pass for the acceptance charter', async () => {
    const r = await run(acceptanceYaml());
    expect(r.ok, JSON.stringify(r.checks)).toBe(true);
    expect(r.checks.map((c) => [c.id, c.status])).toEqual([
      ['schema', 'pass'],
      ['personality', 'pass'],
      ['llm_key', 'pass'],
      ['judge_family', 'pass'],
      ['sandbox_provider', 'pass'],
      ['coding_agent', 'pass'],
      ['git_remote', 'pass'],
      ['merge_path', 'pass'],
      ['initiative', 'pass'],
      ['network', 'pass'],
      // The fixture host wires no planning probe: skipped with a reason, never a pass.
      ['think_ports', 'skipped'],
      ['verifier_mode', 'pass'],
      ['check_image', 'pass'],
      ['workloads', 'pass'],
      ['local_deploy', 'pass'],
    ]);
  });

  it('schema: unknown key and unparseable YAML fail and stop the other checks', async () => {
    const bad = await run(yamlOf(charterDoc({ skipChecks: true })));
    expect(status(bad, 'schema')).toBe('fail');
    expect(bad.checks).toHaveLength(1);
    expect(bad.ok).toBe(false);
    const unparseable = await run('id: [x');
    expect(unparseable.checks[0]).toMatchObject({ id: 'schema', code: 'charter_unparseable' });
  });

  it('schema: a ceiling breach fails with its code', async () => {
    const r = await preflightMission({
      maxAvailableLevel: 4,
      yaml: acceptanceYaml(),
      constitution: { missions: { enabled: true, maxLevel: 1 } },
      probes: fakeProbes(),
      environment: true,
    });
    expect(r.checks[0]).toMatchObject({ id: 'schema', status: 'fail' });
    expect(r.checks[0]?.code).toBeDefined();
  });

  it('personality: unknown fails with personality_unknown', async () => {
    const r = await run(acceptanceWith((d) => (d.personality = 'ghost')));
    expect(r.checks.find((c) => c.id === 'personality')).toMatchObject({
      status: 'fail',
      code: 'personality_unknown',
    });
    expect(r.checks.some((c) => c.id === 'llm_key')).toBe(false);
  });

  it('llm key: missing fails', async () => {
    const r = await run(acceptanceYaml(), fakeProbes({ llmKeyPresent: async () => false }));
    expect(status(r, 'llm_key')).toBe('fail');
    expect(r.ok).toBe(false);
  });

  it('judge_model: no judge at all warns with the fix and never blocks; a judge passes; an unwired or unsure probe adds nothing', async () => {
    const none = await run(acceptanceYaml(), fakeProbes({ hasJudge: async () => false }));
    expect(none.checks.find((c) => c.id === 'judge_model')).toEqual({
      id: 'judge_model',
      status: 'warn',
      code: 'judge_model_missing',
      message: 'no judge model: written criteria are dropped and the checks alone decide',
      fix: 'configure a judge model for this personality',
    });
    expect(none.ok).toBe(true);
    const some = await run(acceptanceYaml(), fakeProbes({ hasJudge: async () => true }));
    expect(status(some, 'judge_model')).toBe('pass');
    expect(
      status(
        await run(acceptanceYaml(), fakeProbes({ hasJudge: async () => null })),
        'judge_model',
      ),
    ).toBeUndefined();
    expect(status(await run(acceptanceYaml()), 'judge_model')).toBeUndefined();
  });

  it('judge family: absent warns at every level and never blocks (mission-preflight-stall.test.ts)', async () => {
    const probes = fakeProbes({ hasCrossFamilyJudge: async () => false });
    const low = await run(
      acceptanceWith((d) => {
        d.level = 1;
      }),
      probes,
    );
    expect(status(low, 'judge_family')).toBe('warn');
    expect(low.ok).toBe(true);
    const high = await run(acceptanceYaml(), probes);
    expect(status(high, 'judge_family')).toBe('warn');
    expect(high.ok).toBe(true);
  });

  it('docker not running fails; a busy port fails and names the port', async () => {
    const down = await run(acceptanceYaml(), fakeProbes({ dockerRunning: async () => false }));
    expect(status(down, 'local_deploy')).toBe('fail');
    const busy = await run(acceptanceYaml(), fakeProbes({ portFree: async (p) => p !== 3000 }));
    const c = busy.checks.find((x) => x.id === 'local_deploy');
    expect(c?.status).toBe('fail');
    expect(c?.message).toContain('3000');
  });

  it('no local deploy: the check is omitted and docker is not probed', async () => {
    const probes = fakeProbes();
    const r = await run(yamlOf(charterDoc()), probes);
    expect(r.checks.some((c) => c.id === 'local_deploy')).toBe(false);
    expect(probes.calls.dockerRunning ?? 0).toBe(0);
  });

  it('environment: false runs only the checks a save runs', async () => {
    const probes = fakeProbes();
    const r = await run(acceptanceYaml(), probes, false);
    expect(r.checks.map((c) => c.id)).toEqual(['schema', 'personality']);
    expect(probes.calls.dockerRunning ?? 0).toBe(0);
    expect(probes.calls.llmKeyPresent ?? 0).toBe(0);
  });

  it('MissionCharterService.save calls preflightMission (save-time checks, no environment probes)', async () => {
    const { service, probes } = makeService();
    const r = await service.save({ yaml: acceptanceYaml(), actor: OWNER });
    expect(r.ok).toBe(true);
    expect(probes.calls.personalityExists).toBe(1);
    expect(probes.calls.dockerRunning ?? 0).toBe(0);
    expect(parseCharter(acceptanceYaml()).ok).toBe(true);
  });
});

describe('sandbox provider, coding agent and owner channel checks', () => {
  const external = (over: Record<string, unknown> = {}) =>
    yamlOf(charterDoc({ level: 1, delivery: { owner_channel: 'telegram:42' }, ...over }));

  it('sandbox: unreachable fails with the fix, reachable passes, the provider named is probed', async () => {
    const seen: string[] = [];
    const down = await run(
      acceptanceYaml(),
      fakeProbes({
        sandboxReachable: async (p) => {
          seen.push(p);
          return false;
        },
      }),
    );
    expect(seen).toEqual(['sandbox-docker']);
    expect(down.checks.find((c) => c.id === 'sandbox_provider')).toMatchObject({
      status: 'fail',
      code: 'sandbox_unreachable',
    });
    expect(down.ok).toBe(false);
  });

  it('sandbox: the charter provider, else the machine default; neither is skipped, not passed', async () => {
    const fallback = await preflightMission({
      maxAvailableLevel: 4,
      yaml: yamlOf(charterDoc({ level: 1 })),
      constitution: OPEN_CONSTITUTION,
      probes: fakeProbes({ sandboxReachable: async (p) => p === 'e2b' }),
      environment: true,
      defaultSandboxProvider: 'e2b',
    });
    expect(status(fallback, 'sandbox_provider')).toBe('pass');
    const none = await run(yamlOf(charterDoc({ level: 1 })));
    expect(none.checks.find((c) => c.id === 'sandbox_provider')).toMatchObject({
      status: 'skipped',
      message: expect.stringContaining('no sandbox provider'),
    });
    // Level 1 with no provider anywhere is also refused by the ceiling check (`schema`); the
    // sandbox check still says why it did not probe.
    expect(status(none, 'schema')).toBe('fail');
  });

  it('level 0 skips the sandbox and coding agent checks with a reason', async () => {
    const probes = fakeProbes();
    const r = await run(yamlOf(charterDoc({ level: 0 })), probes);
    expect(status(r, 'sandbox_provider')).toBe('skipped');
    expect(status(r, 'coding_agent')).toBe('skipped');
    expect(probes.calls.sandboxReachable ?? 0).toBe(0);
    expect(probes.calls.codingAgentInstalled ?? 0).toBe(0);
  });

  it('a probe that cannot tell (null) or is not wired reports skipped with its reason, never a pass', async () => {
    const cannot = await run(
      acceptanceYaml(),
      fakeProbes({ sandboxReachable: async () => null, codingAgentInstalled: async () => null }),
    );
    expect(status(cannot, 'sandbox_provider')).toBe('skipped');
    expect(cannot.checks.find((c) => c.id === 'coding_agent')?.message).toContain('cannot tell');
    const bare = fakeProbes();
    const unwired = await run(acceptanceYaml(), {
      personalityExists: bare.personalityExists,
      llmKeyPresent: bare.llmKeyPresent,
      hasCrossFamilyJudge: bare.hasCrossFamilyJudge,
      dockerRunning: bare.dockerRunning,
      portFree: bare.portFree,
    });
    expect(status(unwired, 'sandbox_provider')).toBe('skipped');
    expect(status(unwired, 'coding_agent')).toBe('skipped');
    expect(unwired.ok).toBe(true);
  });

  it('coding agent ethos: the probe gets the personality, and a failure says to add terminal', async () => {
    const seen: Array<[string, string | undefined]> = [];
    const r = await run(
      acceptanceWith((d) => (d.workspace = { provider: 'sandbox-docker', coding_agent: 'ethos' })),
      fakeProbes({
        codingAgentInstalled: async (n, p) => {
          seen.push([n, p]);
          return false;
        },
      }),
    );
    expect(seen).toHaveLength(1);
    expect(seen[0]?.[0]).toBe('ethos');
    expect(seen[0]?.[1]).toEqual(expect.any(String));
    expect(r.checks.find((c) => c.id === 'coding_agent')).toMatchObject({
      status: 'fail',
      code: 'coding_agent_unknown',
      fix: expect.stringContaining('terminal'),
    });
  });

  it('coding agent: not installed fails with coding_agent_unknown and the fix', async () => {
    const r = await run(
      acceptanceWith((d) => (d.workspace = { provider: 'sandbox-docker', coding_agent: 'codex' })),
      fakeProbes({ codingAgentInstalled: async (n) => n === 'claude' }),
    );
    expect(r.checks.find((c) => c.id === 'coding_agent')).toMatchObject({
      status: 'fail',
      code: 'coding_agent_unknown',
      fix: expect.stringContaining('install'),
    });
  });

  it('owner channel: local needs no adapter; an external platform is probed', async () => {
    const local = fakeProbes();
    const a = await run(acceptanceYaml(), local);
    expect(a.checks.some((c) => c.id === 'owner_channel')).toBe(false);
    expect(local.calls.ownerChannelConfigured ?? 0).toBe(0);
    const seen: string[] = [];
    const ok = await run(
      external(),
      fakeProbes({
        ownerChannelConfigured: async (p) => {
          seen.push(p);
          return true;
        },
      }),
    );
    expect(seen).toEqual(['telegram']);
    expect(status(ok, 'owner_channel')).toBe('pass');
    const missing = await run(
      external(),
      fakeProbes({ ownerChannelConfigured: async () => false }),
    );
    expect(missing.checks.find((c) => c.id === 'owner_channel')).toMatchObject({
      status: 'fail',
      code: 'owner_channel_not_configured',
    });
  });

  it('environment: false runs none of the three', async () => {
    const probes = fakeProbes();
    await run(external(), probes, false);
    expect(probes.calls.sandboxReachable ?? 0).toBe(0);
    expect(probes.calls.codingAgentInstalled ?? 0).toBe(0);
    expect(probes.calls.ownerChannelConfigured ?? 0).toBe(0);
  });

  it('a throwing probe is a failed check, not a crash', async () => {
    const r = await run(
      acceptanceYaml(),
      fakeProbes({
        codingAgentInstalled: async () => {
          throw new Error('boom');
        },
      }),
    );
    expect(r.checks.find((c) => c.id === 'coding_agent')).toMatchObject({
      status: 'fail',
      code: 'environment_probe_failed',
    });
  });
});

describe('N3: a probe that throws is a failed check, not a crash', () => {
  it('an unwired probe fails its check with environment_probe_unwired and the rest still run', async () => {
    const probes = fakeProbes({
      llmKeyPresent: async () => {
        throw new Error('environment_probe_unwired: llmKeyPresent is wired with the setup check');
      },
    });
    const r = await run(acceptanceYaml(), probes);
    expect(r.ok).toBe(false);
    expect(r.checks.find((c) => c.id === 'llm_key')).toMatchObject({
      status: 'fail',
      code: 'environment_probe_unwired',
    });
    expect(status(r, 'schema')).toBe('pass');
    expect(status(r, 'judge_family')).toBe('pass');
    expect(status(r, 'local_deploy')).toBe('pass');
  });

  it('a probe error text is clipped to 200 characters on one line (review 3, L6)', async () => {
    const r = await run(
      acceptanceYaml(),
      fakeProbes({
        codingAgentInstalled: async () => {
          throw new Error(`first line\n${'x'.repeat(500)}\nsecond line`);
        },
      }),
    );
    const message = r.checks.find((c) => c.id === 'coding_agent')?.message ?? '';
    expect(message).not.toContain('\n');
    expect(message.length).toBeLessThanOrEqual(201);
    expect(message.startsWith('first line xxx')).toBe(true);
  });

  it('any other throwing probe is environment_probe_failed (docker, judge and port too)', async () => {
    const boom = async (): Promise<never> => {
      throw new Error('down');
    };
    const r = await run(
      acceptanceYaml(),
      fakeProbes({ hasCrossFamilyJudge: boom, dockerRunning: boom }),
    );
    expect(r.checks.find((c) => c.id === 'judge_family')).toMatchObject({
      status: 'fail',
      code: 'environment_probe_failed',
    });
    expect(r.checks.find((c) => c.id === 'local_deploy')).toMatchObject({
      status: 'fail',
      code: 'environment_probe_failed',
    });
    const port = await run(acceptanceYaml(), fakeProbes({ portFree: boom }));
    expect(port.checks.find((c) => c.id === 'local_deploy')).toMatchObject({
      status: 'fail',
      code: 'environment_probe_failed',
    });
  });
});

describe('posture and coding agent registry (Task 2.4b)', () => {
  const l1 = (workspace: Record<string, unknown>) => yamlOf(charterDoc({ level: 1, workspace }));

  it('posture: a local provider fails with posture_local, at save time and in the full check', async () => {
    const yaml = l1({ provider: 'local' });
    const full = await run(yaml);
    expect(full.checks.find((c) => c.id === 'sandbox_provider')).toMatchObject({
      status: 'fail',
      code: 'posture_local',
      fix: expect.stringContaining('sandbox'),
    });
    expect(full.ok).toBe(false);
    const save = await run(yaml, fakeProbes(), false);
    expect(save.checks.find((c) => c.id === 'sandbox_provider')).toMatchObject({
      status: 'fail',
      code: 'posture_local',
    });
  });

  it('posture: personality tools on the host fail, a probe that cannot tell is skipped', async () => {
    const host = await run(
      l1({ provider: 'e2b' }),
      fakeProbes({ personalityToolsInSandbox: async () => false }),
    );
    expect(host.checks.find((c) => c.id === 'sandbox_provider')).toMatchObject({
      status: 'fail',
      code: 'posture_local',
    });
    const unsure = await run(
      l1({ provider: 'e2b' }),
      fakeProbes({ personalityToolsInSandbox: async () => null }),
    );
    expect(status(unsure, 'sandbox_provider')).toBe('warn');
    expect(unsure.checks.find((c) => c.id === 'sandbox_provider')?.message).toContain(
      'cannot tell',
    );
    expect(unsure.ok).toBe(true);
  });

  it('posture: a throwing probe is a refusal-shaped skip, never a pass', async () => {
    const r = await run(
      l1({ provider: 'e2b' }),
      fakeProbes({
        personalityToolsInSandbox: async () => {
          throw new Error('boom');
        },
      }),
    );
    expect(status(r, 'sandbox_provider')).toBe('warn');
  });

  it('coding agent: a name no registered runner has fails coding_agent_unknown, once', async () => {
    const probes = fakeProbes({ codingAgentRegistered: async (n) => n === 'claude' });
    const full = await run(l1({ provider: 'e2b', coding_agent: 'codex' }), probes);
    const checks = full.checks.filter((c) => c.id === 'coding_agent');
    expect(checks).toHaveLength(1);
    expect(checks[0]).toMatchObject({ status: 'fail', code: 'coding_agent_unknown' });
    expect(probes.calls.codingAgentInstalled ?? 0).toBe(0);
    const save = await run(l1({ provider: 'e2b', coding_agent: 'codex' }), probes, false);
    expect(save.checks.find((c) => c.id === 'coding_agent')).toMatchObject({
      status: 'fail',
      code: 'coding_agent_unknown',
    });
    const ok = await run(l1({ provider: 'e2b' }), probes);
    expect(status(ok, 'coding_agent')).toBe('pass');
  });
});
