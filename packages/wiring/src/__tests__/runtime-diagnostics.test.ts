// plan actionable-failures §4.7 / L2.1 — `diagnoseRuntime`: the checks `diagnose` reports, built
// from the SAME `resolveTurn` the exec tools use. Read-only: the injected probes are the only I/O.
import { ForbiddenMountError } from '@ethosagent/execution-docker';
import type { ExecutionPosture, MountSpec, PersonalityConfig } from '@ethosagent/types';
import { describe, expect, it, vi } from 'vitest';
import { diagnoseRuntime } from '../runtime-diagnostics';

const IMAGE = `mirror.gcr.io/library/node@sha256:${'0'.repeat(64)}`;
const MOUNTS: MountSpec[] = [{ hostPath: '/work', containerPath: '/work', mode: 'rw' }];
const PERSON = {
  id: 'swing-trader',
  name: 'swing-trader',
  toolset: ['terminal'],
} as PersonalityConfig;

function posture(over: Partial<ExecutionPosture>): ExecutionPosture {
  return {
    backend: 'docker',
    networkMode: 'none',
    memoryMb: 512,
    containerized: false,
    mounts: [],
    scratchPaths: ['/tmp'],
    ...over,
  } as ExecutionPosture;
}

function deps(over: {
  turn?: unknown;
  image?: string | undefined;
  info?: { ok: boolean; stderr: string };
  presence?: 'present' | 'missing' | 'unknown';
}) {
  const inspectImage = vi.fn(async () => over.presence ?? 'present');
  const probeDockerInfo = vi.fn(async () => over.info ?? { ok: true, stderr: '' });
  return {
    inspectImage,
    probeDockerInfo,
    d: {
      resolveTurn: async () =>
        (over.turn ?? {
          person: PERSON,
          posture: posture({}),
          backend: { name: 'docker', mountsFor: () => MOUNTS },
        }) as never,
      dockerImage: 'image' in over ? over.image : IMAGE,
      inspectImage,
      probeDockerInfo,
    },
  };
}

const check = (r: Awaited<ReturnType<typeof diagnoseRuntime>>, id: string) =>
  r.checks.find((c) => c.id === id);

describe('diagnoseRuntime', () => {
  it('a docker personality with an unpulled image: image-pulled is an error with the pull remedy', async () => {
    const { d } = deps({ presence: 'missing' });
    const r = await diagnoseRuntime('swing-trader', d);
    expect(check(r, 'image-pulled')).toMatchObject({
      status: 'error',
      remedy: { id: 'DOCKER_IMAGE_NOT_PULLED', command: `docker pull ${IMAGE}`, where: 'host' },
    });
    expect(check(r, 'docker-daemon')?.status).toBe('ok');
    expect(check(r, 'image-configured')?.status).toBe('ok');
  });

  it('execution reads backend docker, no host binaries, no socket, and the real mounts', async () => {
    const r = await diagnoseRuntime('swing-trader', deps({}).d);
    expect(r.execution).toMatchObject({
      backend: 'docker',
      networkMode: 'none',
      hostBinariesReachable: false,
      dockerSocketReachable: false,
      mounts: MOUNTS,
    });
  });

  it('a present image is all ok', async () => {
    const r = await diagnoseRuntime('swing-trader', deps({ presence: 'present' }).d);
    expect(r.checks.filter((c) => c.status !== 'ok')).toEqual([]);
  });

  it('an unreachable daemon carries docker info stderr, the daemon remedy, and skips the image probe', async () => {
    const { d, inspectImage } = deps({
      info: { ok: false, stderr: 'permission denied while trying to connect to the docker API' },
    });
    const r = await diagnoseRuntime('swing-trader', d);
    const daemon = check(r, 'docker-daemon');
    expect(daemon?.status).toBe('error');
    expect(daemon?.message).toContain('permission denied');
    expect(daemon?.remedy?.id).toBe('DOCKER_UNAVAILABLE');
    expect(inspectImage).not.toHaveBeenCalled();
    expect(check(r, 'image-pulled')?.status).toBe('warn');
  });

  it('no image configured: image-configured is an error with the missing-image remedy', async () => {
    const { d, inspectImage } = deps({ image: undefined });
    const r = await diagnoseRuntime('swing-trader', d);
    expect(check(r, 'image-configured')).toMatchObject({
      status: 'error',
      remedy: { id: 'DOCKER_IMAGE_MISSING' },
    });
    expect(inspectImage).not.toHaveBeenCalled();
  });

  it('an unpinned image is an error with the pin remedy and is never inspected', async () => {
    const { d, inspectImage } = deps({ image: 'node:24' });
    const r = await diagnoseRuntime('swing-trader', d);
    expect(check(r, 'image-configured')).toMatchObject({
      status: 'error',
      remedy: { id: 'INVALID_IMAGE_REF' },
    });
    expect(inspectImage).not.toHaveBeenCalled();
  });

  it('an unknown inspection is a warning, never an error', async () => {
    const r = await diagnoseRuntime('swing-trader', deps({ presence: 'unknown' }).d);
    expect(check(r, 'image-pulled')?.status).toBe('warn');
  });

  it('a forbidden mount is an error carrying that error remedy, with no mounts listed', async () => {
    const turn = {
      person: PERSON,
      posture: posture({}),
      backend: {
        name: 'docker',
        mountsFor: () => {
          throw new ForbiddenMountError('/var/run/docker.sock');
        },
      },
    };
    const r = await diagnoseRuntime('swing-trader', deps({ turn }).d);
    expect(check(r, 'mounts')).toMatchObject({
      status: 'error',
      remedy: { id: 'FORBIDDEN_MOUNT' },
    });
    expect(r.execution.mounts).toEqual([]);
  });

  it('an ssh personality: backend ssh, no docker checks, no docker probes', async () => {
    const { d, probeDockerInfo, inspectImage } = deps({
      turn: {
        person: PERSON,
        posture: posture({ backend: 'ssh', sshTarget: 'build@host' }),
        backend: { name: 'ssh', mountsFor: () => [] },
      },
    });
    const r = await diagnoseRuntime('swing-trader', d);
    expect(r.execution.backend).toBe('ssh');
    expect(r.checks.map((c) => c.id)).toEqual(['execution']);
    expect(probeDockerInfo).not.toHaveBeenCalled();
    expect(inspectImage).not.toHaveBeenCalled();
  });

  it('a refused turn (backend could not be built) is an execution error in its own words', async () => {
    const turn = { person: PERSON, posture: posture({}), buildError: 'daemon exploded' };
    const r = await diagnoseRuntime('swing-trader', deps({ turn }).d);
    expect(check(r, 'execution')).toMatchObject({ status: 'error' });
    expect(check(r, 'execution')?.message).toContain('daemon exploded');
  });

  it('an unknown personality is backend none with an error check', async () => {
    const { d } = deps({});
    const r = await diagnoseRuntime('ghost', { ...d, resolveTurn: async () => undefined });
    expect(r.execution.backend).toBe('none');
    expect(check(r, 'execution')?.status).toBe('error');
  });

  it('a chat-only personality is backend none and ok', async () => {
    const r = await diagnoseRuntime(
      'chat',
      deps({ turn: { person: PERSON, posture: posture({ backend: 'none' }) } }).d,
    );
    expect(r.execution.backend).toBe('none');
    expect(r.checks.every((c) => c.status === 'ok')).toBe(true);
  });

  it('adds the posture scratch paths to the execution context', async () => {
    const r = await diagnoseRuntime('swing-trader', deps({}).d);
    expect(r.execution.scratch).toEqual(['/tmp']);
  });

  // plan actionable-failures review: the exec router refuses (`resolveExecRefusal`) when a
  // non-local posture has no backend; diagnose must say so instead of reading green.
  it('docker posture with no backend (dockerAbsent): an execution error, no green daemon/image checks', async () => {
    const turn = {
      person: PERSON,
      posture: posture({
        dockerAbsent: { consentForbiddenReason: 'local fallback refused by test' },
      } as never),
    };
    const { d, probeDockerInfo, inspectImage } = deps({ turn });
    const r = await diagnoseRuntime('swing-trader', d);
    expect(check(r, 'execution')?.status).toBe('error');
    expect(check(r, 'execution')?.message).toContain('local fallback refused by test');
    expect(r.checks.filter((c) => c.status === 'ok')).toEqual([]);
    expect(probeDockerInfo).not.toHaveBeenCalled();
    expect(inspectImage).not.toHaveBeenCalled();
  });

  it('docker posture with no backend and no stated reason still errors, in the exec tools own words', async () => {
    const turn = { person: PERSON, posture: posture({}) };
    const r = await diagnoseRuntime('swing-trader', deps({ turn }).d);
    expect(check(r, 'execution')?.status).toBe('error');
    expect(r.checks.filter((c) => c.status === 'ok')).toEqual([]);
  });

  it('ssh posture with no backend (sshRefused) is an error carrying the refusal, not "Commands run over ssh"', async () => {
    const turn = {
      person: PERSON,
      posture: posture({
        backend: 'ssh',
        sshRefused: { reason: 'unconfigured', message: 'no ssh target configured' },
      } as never),
    };
    const r = await diagnoseRuntime('swing-trader', deps({ turn }).d);
    expect(check(r, 'execution')).toMatchObject({ status: 'error' });
    expect(check(r, 'execution')?.message).toContain('no ssh target configured');
    expect(JSON.stringify(r)).not.toContain('Commands run over ssh');
  });

  it('sandbox posture with no backend (sandboxRefused) is an error', async () => {
    const turn = {
      person: PERSON,
      posture: posture({
        backend: 'sandbox',
        sandboxRefused: { message: 'sandbox provider not wired' },
      } as never),
    };
    const r = await diagnoseRuntime('swing-trader', deps({ turn }).d);
    expect(check(r, 'execution')?.status).toBe('error');
    expect(check(r, 'execution')?.message).toContain('sandbox provider not wired');
  });

  it('a none posture is reported ok (it is a declaration, not a failure)', async () => {
    const r = await diagnoseRuntime(
      'chat',
      deps({ turn: { person: PERSON, posture: posture({ backend: 'none' }) } }).d,
    );
    expect(check(r, 'execution')?.status).toBe('ok');
  });

  // Rule 12 pin: the output may contain ONLY these fields and check ids. A new field or check
  // fails here, so a reviewer must decide whether it can carry a secret or another audience's data.
  it('the output holds only allowlisted fields and check ids, recursively', async () => {
    const ALLOWED_TOP = ['execution', 'checks'];
    const ALLOWED_EXECUTION = [
      'backend',
      'networkMode',
      'mounts',
      'scratch',
      'hostBinariesReachable',
      'dockerSocketReachable',
    ];
    const ALLOWED_MOUNT = ['hostPath', 'containerPath', 'mode'];
    const ALLOWED_CHECK = ['id', 'status', 'message', 'remedy'];
    const ALLOWED_REMEDY = ['id', 'summary', 'command', 'where', 'safeToAutoApply'];
    const ALLOWED_IDS = [
      'execution',
      'mounts',
      'docker-daemon',
      'image-configured',
      'image-pulled',
    ];
    const only = (o: object, allowed: string[]) =>
      expect(Object.keys(o).filter((k) => !allowed.includes(k))).toEqual([]);
    const turns = [
      undefined,
      {
        person: PERSON,
        posture: posture({ backend: 'ssh', sshTarget: 'u@h' }),
        backend: { name: 'ssh', mountsFor: () => [] },
      },
      { person: PERSON, posture: posture({}), buildError: 'x' },
    ];
    const outputs = [
      await diagnoseRuntime('swing-trader', deps({ presence: 'missing' }).d),
      await diagnoseRuntime('swing-trader', deps({ info: { ok: false, stderr: 'e' } }).d),
      await diagnoseRuntime('swing-trader', deps({ image: undefined }).d),
      ...(await Promise.all(
        turns.map((t) => diagnoseRuntime('swing-trader', deps({ turn: t }).d)),
      )),
    ];
    for (const r of outputs) {
      only(r, ALLOWED_TOP);
      only(r.execution, ALLOWED_EXECUTION);
      for (const m of r.execution.mounts) only(m, ALLOWED_MOUNT);
      for (const c of r.checks) {
        only(c, ALLOWED_CHECK);
        expect(ALLOWED_IDS).toContain(c.id);
        if (c.remedy) only(c.remedy, ALLOWED_REMEDY);
      }
    }
  });
});
