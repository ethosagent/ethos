// plan actionable-failures §4.9: `ethos serve` prints each failing runtime check with its fix
// command at startup, and starts anyway. `runServe` never returns while healthy, so the report
// is a function the startup path calls un-awaited (`startRuntimePreflight`); the source pin at the
// bottom ties it to the listening lines.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { ExecutionPosture } from '@ethosagent/types';
import type { DiagnoseRuntimeDeps } from '@ethosagent/wiring';
import { describe, expect, it, vi } from 'vitest';
import { startRuntimePreflight } from '../serve-preflight';

const IMAGE = `mirror.gcr.io/library/node@sha256:${'0'.repeat(64)}`;
const docker = {
  backend: 'docker',
  networkMode: 'none',
  memoryMb: 512,
  containerized: false,
  mounts: [],
  scratchPaths: ['/tmp'],
} as unknown as ExecutionPosture;

function deps(presence: 'present' | 'missing', daemonOk = true): DiagnoseRuntimeDeps {
  return {
    resolveTurn: async (id) =>
      ({
        person: { id, name: id },
        posture: docker,
        backend: { name: 'docker', mountsFor: () => [] },
      }) as never,
    dockerImage: IMAGE,
    probeDockerInfo: async () => ({ ok: daemonOk, stderr: daemonOk ? '' : 'no daemon' }),
    inspectImage: async () => presence,
  };
}

const postureFor = () => ({ backend: 'docker' });

describe('startRuntimePreflight', () => {
  it('diagnoses only docker-posture personalities: no backend is built for the others', async () => {
    const d = deps('missing');
    const resolved: string[] = [];
    const spy = {
      ...d,
      resolveTurn: async (id: string) => {
        resolved.push(id);
        return d.resolveTurn(id);
      },
    };
    const lines: string[] = [];
    await startRuntimePreflight({
      deps: spy,
      personalityIds: ['a', 'ssh-one', 'none-one'],
      postureFor: (id) => ({ backend: id === 'a' ? 'docker' : id === 'ssh-one' ? 'ssh' : 'none' }),
      write: (l) => lines.push(l),
    });
    expect(resolved).toEqual(['a']);
  });

  it('prints nothing after shutdown has begun', async () => {
    const write = vi.fn();
    const n = await startRuntimePreflight({
      deps: deps('missing'),
      personalityIds: ['a'],
      postureFor,
      isClosed: () => true,
      write,
    });
    expect(n).toBe(0);
    expect(write).not.toHaveBeenCalled();
  });

  it('prints the failing check and its pull command, once for personalities that share it', async () => {
    const lines: string[] = [];
    const n = await startRuntimePreflight({
      deps: deps('missing'),
      personalityIds: ['a', 'b'],
      postureFor,
      write: (l) => lines.push(l),
    });
    expect(n).toBe(2);
    const text = lines.join('\n');
    expect(text).toContain(`docker pull ${IMAGE}`);
    expect(text).toContain('a, b');
    expect(lines.filter((l) => l.includes('docker pull')).length).toBe(1);
  });

  it('prints nothing when every check passes', async () => {
    const write = vi.fn();
    expect(
      await startRuntimePreflight({
        deps: deps('present'),
        personalityIds: ['a'],
        postureFor,
        write,
      }),
    ).toBe(0);
    expect(write).not.toHaveBeenCalled();
  });

  it('never rejects: a throwing deps or writer is swallowed so the server still starts', async () => {
    const bad = { ...deps('missing'), resolveTurn: async () => Promise.reject(new Error('boom')) };
    await expect(
      startRuntimePreflight({ deps: bad, personalityIds: ['a'], postureFor, write: () => {} }),
    ).resolves.toBeTypeOf('number');
    await expect(
      startRuntimePreflight({
        deps: deps('missing'),
        personalityIds: ['a'],
        postureFor,
        write: () => {
          throw new Error('stdout closed');
        },
      }),
    ).resolves.toBeTypeOf('number');
  });

  it('is a no-op without deps (team-coordinator path builds none)', async () => {
    const write = vi.fn();
    expect(
      await startRuntimePreflight({ deps: undefined, personalityIds: ['a'], postureFor, write }),
    ).toBe(0);
    expect(write).not.toHaveBeenCalled();
  });
});

describe('serve.ts wiring', () => {
  const src = readFileSync(join(__dirname, '..', 'serve.ts'), 'utf8');

  it('starts the preflight after the web UI is listening and does not await it', () => {
    const listen = src.indexOf('ethos web UI listening on');
    const call = src.indexOf('startRuntimePreflight(');
    expect(listen).toBeGreaterThan(0);
    expect(call).toBeGreaterThan(listen);
    expect(src).not.toMatch(/await startRuntimePreflight\(/);
  });
});
