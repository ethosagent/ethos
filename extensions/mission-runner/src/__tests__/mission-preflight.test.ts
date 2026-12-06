import { describe, expect, it } from 'vitest';
import { parseCharter } from '../charter';
import { preflightMission } from '../preflight';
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

const run = (yaml: string, probes = fakeProbes(), environment = true) =>
  preflightMission({ yaml, constitution: OPEN_CONSTITUTION, probes, environment });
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

  it('judge family: absent warns, does not fail', async () => {
    const r = await run(acceptanceYaml(), fakeProbes({ hasCrossFamilyJudge: async () => false }));
    expect(status(r, 'judge_family')).toBe('warn');
    expect(r.ok).toBe(true);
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
