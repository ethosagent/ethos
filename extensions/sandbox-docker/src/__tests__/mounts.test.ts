import { describe, expect, it } from 'vitest';
import { buildRunArgs, type RunOptions } from '../index';

const CONTAINER = 'ethos-sandbox-test';
const DIGEST_IMAGE = `node@sha256:${'a'.repeat(64)}`;

function baseOpts(overrides: RunOptions = {}): RunOptions {
  return overrides;
}

describe('buildRunArgs', () => {
  it('snapshots default hardening flags for run(image, [true]) with no new options', () => {
    const args = buildRunArgs('node:24', ['true'], baseOpts(), CONTAINER);
    expect(args).toEqual([
      'docker',
      'run',
      '--rm',
      '--name',
      CONTAINER,
      '--network',
      'none',
      '--memory=256m',
      '--memory-swap',
      '256m',
      '--cpus',
      '2',
      '--pids-limit',
      '256',
      '--cap-drop',
      'ALL',
      '--security-opt',
      'no-new-privileges',
      '--',
      'node:24',
      'true',
    ]);
  });

  it('emits -v host:container:ro per ro mount', () => {
    const args = buildRunArgs(
      DIGEST_IMAGE,
      ['true'],
      baseOpts({
        mounts: [{ hostPath: '/host/a', containerPath: '/work/a', mode: 'ro' }],
      }),
      CONTAINER,
    );
    expect(args).toContain('-v');
    expect(args).toContain('/host/a:/work/a:ro');
  });

  it('emits -v host:container:rw for rw mounts', () => {
    const args = buildRunArgs(
      DIGEST_IMAGE,
      ['true'],
      baseOpts({
        mounts: [{ hostPath: '/host/b', containerPath: '/work/b', mode: 'rw' }],
      }),
      CONTAINER,
    );
    expect(args).toContain('/host/b:/work/b:rw');
  });

  it('emits --workdir when workdir is set', () => {
    const args = buildRunArgs(
      DIGEST_IMAGE,
      ['true'],
      baseOpts({ workdir: '/workspace' }),
      CONTAINER,
    );
    const i = args.indexOf('--workdir');
    expect(i).toBeGreaterThan(-1);
    expect(args[i + 1]).toBe('/workspace');
  });

  it('requireDigest rejects untagged image references', () => {
    expect(() =>
      buildRunArgs('node:24', ['true'], baseOpts({ requireDigest: true }), CONTAINER),
    ).toThrow();
  });

  it('requireDigest accepts an image pinned by sha256 digest', () => {
    expect(() =>
      buildRunArgs(DIGEST_IMAGE, ['true'], baseOpts({ requireDigest: true }), CONTAINER),
    ).not.toThrow();
  });

  it('refuses mount hostPath containing colon', () => {
    expect(() =>
      buildRunArgs(
        DIGEST_IMAGE,
        ['true'],
        baseOpts({
          mounts: [{ hostPath: '/bad:path', containerPath: '/work', mode: 'ro' }],
        }),
        CONTAINER,
      ),
    ).toThrow();
  });

  it('refuses mount hostPath containing newline', () => {
    expect(() =>
      buildRunArgs(
        DIGEST_IMAGE,
        ['true'],
        baseOpts({
          mounts: [{ hostPath: '/bad\npath', containerPath: '/work', mode: 'ro' }],
        }),
        CONTAINER,
      ),
    ).toThrow();
  });
});
