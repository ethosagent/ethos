// plan actionable-failures §4.9 — `runtimePreflight`: `diagnoseRuntime` over many personalities,
// failing checks only, never throws, never mutates (the probes are the only I/O).
import type { ExecutionPosture, PersonalityConfig } from '@ethosagent/types';
import { describe, expect, it, vi } from 'vitest';
import { runtimePreflight } from '../runtime-diagnostics';

const IMAGE = `mirror.gcr.io/library/node@sha256:${'0'.repeat(64)}`;
const PERSON = { id: 'p', name: 'p', toolset: ['terminal'] } as PersonalityConfig;
const docker = {
  backend: 'docker',
  networkMode: 'none',
  memoryMb: 512,
  containerized: false,
  mounts: [],
  scratchPaths: ['/tmp'],
} as unknown as ExecutionPosture;
const local = { backend: 'local' } as unknown as ExecutionPosture;

function deps(over: {
  postures?: Record<string, ExecutionPosture>;
  info?: { ok: boolean; stderr: string };
  presence?: 'present' | 'missing' | 'unknown';
  infoThrows?: boolean;
}) {
  const probeDockerInfo = vi.fn(async () => {
    if (over.infoThrows) throw new Error('spawn docker ENOENT');
    return over.info ?? { ok: true, stderr: '' };
  });
  const inspectImage = vi.fn(async () => over.presence ?? 'present');
  return {
    probeDockerInfo,
    inspectImage,
    d: {
      resolveTurn: async (id: string) => {
        const posture = over.postures?.[id];
        if (!posture) return undefined;
        return {
          person: { ...PERSON, id },
          posture,
          backend: { name: posture.backend, mountsFor: () => [] },
        } as never;
      },
      dockerImage: IMAGE,
      probeDockerInfo,
      inspectImage,
    },
  };
}

describe('runtimePreflight', () => {
  it('returns only failing checks, tagged with the personality', async () => {
    const { d } = deps({ postures: { a: docker, b: local }, presence: 'missing' });
    const out = await runtimePreflight(['a', 'b'], d);
    expect(out).toHaveLength(1);
    expect(out[0]).toMatchObject({
      personalityId: 'a',
      check: {
        id: 'image-pulled',
        status: 'error',
        remedy: { id: 'DOCKER_IMAGE_NOT_PULLED', command: `docker pull ${IMAGE}` },
      },
    });
  });

  it('is empty when everything is ok', async () => {
    const { d } = deps({ postures: { a: docker, b: local } });
    expect(await runtimePreflight(['a', 'b'], d)).toEqual([]);
  });

  it('never throws when Docker is absent: a probe that throws becomes a finding', async () => {
    const { d } = deps({ postures: { a: docker }, infoThrows: true });
    const out = await runtimePreflight(['a'], d);
    expect(out).toHaveLength(1);
    expect(out[0]?.personalityId).toBe('a');
    expect(out[0]?.check.status).toBe('error');
  });

  it('a daemon that is down is reported with its remedy and the image is not probed', async () => {
    const { d, inspectImage } = deps({
      postures: { a: docker },
      info: { ok: false, stderr: 'Cannot connect' },
    });
    const out = await runtimePreflight(['a'], d);
    expect(out.map((f) => f.check.id)).toContain('docker-daemon');
    expect(inspectImage).not.toHaveBeenCalled();
  });

  it('probes docker once per run however many personalities are docker', async () => {
    const { d, probeDockerInfo, inspectImage } = deps({
      postures: { a: docker, b: docker, c: docker },
      presence: 'missing',
    });
    const out = await runtimePreflight(['a', 'b', 'c'], d);
    expect(out).toHaveLength(3);
    expect(probeDockerInfo).toHaveBeenCalledTimes(1);
    expect(inspectImage).toHaveBeenCalledTimes(1);
  });

  it('an unknown personality is a finding, not a throw', async () => {
    const { d } = deps({ postures: {} });
    const out = await runtimePreflight(['ghost'], d);
    expect(out[0]).toMatchObject({ personalityId: 'ghost', check: { id: 'execution' } });
  });
});
