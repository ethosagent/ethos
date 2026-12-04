import { ForbiddenMountError, InvalidImageRefError } from '@ethosagent/execution-docker';
import { describe, expect, it } from 'vitest';
import { buildCheckArgs, checkContainerName } from '../docker-sandbox';
import type { CheckRunPlan } from '../sandbox';

const IMAGE = `debian@sha256:${'a'.repeat(64)}`;

const plan = (over: Partial<CheckRunPlan> = {}): CheckRunPlan => ({
  goalId: 'goal-12345678-abcd',
  attemptN: 2,
  checkId: 'unit',
  image: IMAGE,
  run: 'echo hi',
  timeoutSec: 30,
  network: 'none',
  env: {},
  workspace: { hostPath: '/work/repo', mode: 'snapshot' },
  lockedFiles: [],
  wantJUnit: false,
  ...over,
});

const build = (p: CheckRunPlan, extra: Record<string, unknown> = {}) =>
  buildCheckArgs({
    plan: p,
    stagingDir: '/stage/g/2/unit',
    containerName: 'ethos-verify-x',
    memoryMb: 512,
    diskMb: 0,
    uid: 1000,
    gid: 1000,
    ...extra,
  });

const mounts = (args: string[]): string[] =>
  args.flatMap((a, i) => (args[i - 1] === '-v' ? [a] : []));

describe('buildCheckArgs', () => {
  it('docker args: ro src, ro locked, rw out, no docker.sock, digest-pinned', () => {
    const args = build(plan());
    expect(mounts(args)).toEqual([
      '/work/repo:/src:ro',
      '/stage/g/2/unit/locked:/locked:ro',
      '/stage/g/2/unit/work:/work:rw',
      '/stage/g/2/unit/out:/out:rw',
    ]);
    expect(args.join(' ')).not.toContain('docker.sock');
    expect(args).toContain(IMAGE);
    expect(args).toContain('--rm');
    expect(args).toContain('--pull=never');
    expect(args.slice(args.indexOf('--cap-drop'), args.indexOf('--cap-drop') + 2)).toEqual([
      '--cap-drop',
      'ALL',
    ]);
    expect(args).toContain('no-new-privileges');
    expect(args[args.indexOf('--network') + 1]).toBe('none');
    expect(args[args.indexOf('--user') + 1]).toBe('1000:1000');
  });

  it('refuses an image that is not digest-pinned', () => {
    expect(() => build(plan({ image: 'debian:bookworm' }))).toThrow(InvalidImageRefError);
  });

  it('refuses a forbidden workspace mount', () => {
    expect(() =>
      build(plan({ workspace: { hostPath: '/var/run/docker.sock', mode: 'snapshot' } })),
    ).toThrow(ForbiddenMountError);
    expect(() => build(plan({ workspace: { hostPath: '/proc/self', mode: 'readonly' } }))).toThrow(
      ForbiddenMountError,
    );
  });

  it('refuses a workspace path that docker -v would misparse', () => {
    expect(() => build(plan({ workspace: { hostPath: '/a:b', mode: 'snapshot' } }))).toThrow(
      /unsafe/,
    );
  });

  it('egress maps to bridge', () => {
    const args = build(plan({ network: 'bridge' }));
    expect(args[args.indexOf('--network') + 1]).toBe('bridge');
  });

  it('readonly workspace mounts only src and out (no locked, no work)', () => {
    const args = build(plan({ workspace: { hostPath: '/work/repo', mode: 'readonly' } }));
    expect(mounts(args)).toEqual(['/work/repo:/src:ro', '/stage/g/2/unit/out:/out:rw']);
  });

  it('secrets are passed by name only; values never reach argv', () => {
    const args = build(plan({ env: { ETHOS_CHECK_DSN: 'postgres://u:hunter2@h/db' } }));
    const joined = args.join('\0');
    expect(joined).not.toContain('hunter2');
    const i = args.indexOf('ETHOS_CHECK_DSN');
    expect(args[i - 1]).toBe('-e');
  });

  it('refuses an env name that is not a plain identifier', () => {
    expect(() => build(plan({ env: { 'A=B': 'x' } }))).toThrow(/env name/);
  });

  it('runs the prelude, then the check, through bash -lc', () => {
    const args = build(plan({ run: 'echo CHECK_BODY' }));
    expect(args.slice(-4, -1)).toEqual([IMAGE, 'bash', '-lc']);
    const script = args[args.length - 1] ?? '';
    expect(script).toContain('cp -a /src/. /work/');
    expect(script).toContain('cp -a --remove-destination /locked/. /work/');
    expect(script.indexOf('/locked/. /work/')).toBeLessThan(script.indexOf('echo CHECK_BODY'));
  });
});

describe('checkContainerName', () => {
  it('follows ethos-verify-<goalId8>-<n>-<checkId> with a docker-safe charset', () => {
    expect(checkContainerName(plan())).toBe('ethos-verify-goal-123-2-unit');
    expect(checkContainerName(plan({ goalId: 'we!rd/id', checkId: 'a_b' }))).toMatch(
      /^ethos-verify-[A-Za-z0-9_.-]+-2-a_b$/,
    );
  });
});
