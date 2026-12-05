import { InvalidImageRefError } from '@ethosagent/execution-docker';
import { describe, expect, it, vi } from 'vitest';
import {
  assertEnvNames,
  buildCheckCreateArgs,
  buildUtilityArgs,
  causeForPrelude,
  checkContainerName,
  cliEnv,
  DockerCheckSandbox,
  FREEZE_SCRIPT,
  FREEZE_UNSETTLED,
  freezeExecArgs,
  gitDisplayScript,
  PRELUDE_NOSPACE,
  SNAPSHOT_PRELUDE,
  setupExecArgs,
} from '../docker-sandbox';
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
  buildCheckCreateArgs({
    plan: p,
    stagingDir: '/stage/g-2-unit-ab12',
    containerName: 'ethos-verify-x',
    memoryMb: 512,
    diskMb: 0,
    uid: 1000,
    gid: 1000,
    ...extra,
  });

const mounts = (args: string[]): string[] =>
  args.flatMap((a, i) => (args[i - 1] === '-v' ? [a] : []));

describe('buildCheckCreateArgs', () => {
  it('creates (not runs) an idle container: ro src, ro locked, nothing else from the host', () => {
    const args = build(plan());
    expect(args[0]).toBe('create');
    expect(args).not.toContain('-d');
    expect(args).not.toContain('--rm');
    expect(mounts(args)).toEqual(['/work/repo:/src:ro', '/stage/g-2-unit-ab12/locked:/locked:ro']);
    expect(args.slice(-3)).toEqual([IMAGE, 'sleep', '150']);
    expect(args.join(' ')).not.toContain('docker.sock');
    expect(args).toContain('--pull=never');
    expect(args.slice(args.indexOf('--cap-drop'), args.indexOf('--cap-drop') + 2)).toEqual([
      '--cap-drop',
      'ALL',
    ]);
    expect(args).toContain('no-new-privileges');
    expect(args[args.indexOf('--network') + 1]).toBe('none');
    expect(args[args.indexOf('--user') + 1]).toBe('1000:1000');
  });

  it('no writable host mount of any kind', () => {
    for (const m of mounts(build(plan()))) expect(m.endsWith(':ro')).toBe(true);
  });

  it('passes --storage-opt only when diskMb > 0', () => {
    expect(build(plan())).not.toContain('--storage-opt');
    const args = build(plan(), { diskMb: 2048 });
    expect(args[args.indexOf('--storage-opt') + 1]).toBe('size=2048m');
  });

  it('refuses an image that is not digest-pinned', () => {
    expect(() => build(plan({ image: 'debian:bookworm' }))).toThrow(InvalidImageRefError);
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

  it('readonly workspace mounts only src (no locked)', () => {
    const args = build(plan({ workspace: { hostPath: '/work/repo', mode: 'readonly' } }));
    expect(mounts(args)).toEqual(['/work/repo:/src:ro']);
  });

  it('readonly workspace with locked files fails closed', () => {
    expect(() =>
      build(
        plan({
          workspace: { hostPath: '/work/repo', mode: 'readonly' },
          lockedFiles: [{ path: 'a', content: 'b' }],
        }),
      ),
    ).toThrow(/readonly/);
  });

  it('secrets are passed by name only; values never reach argv', () => {
    const args = build(plan({ env: { ETHOS_CHECK_DSN: 'postgres://u:hunter2@h/db' } }));
    expect(args.join('\0')).not.toContain('hunter2');
    expect(args[args.indexOf('ETHOS_CHECK_DSN') - 1]).toBe('-e');
  });

  it('refuses env names that are not plain identifiers or that steer the docker CLI', () => {
    expect(() => build(plan({ env: { 'A=B': 'x' } }))).toThrow(/not an allowed/);
    for (const n of [
      'DOCKER_HOST',
      'DOCKER_CONTEXT',
      'DOCKER_CONFIG',
      'PATH',
      'HOME',
      'LD_PRELOAD',
    ]) {
      expect(() => assertEnvNames([n])).toThrow(/not an allowed/);
    }
    expect(() => assertEnvNames(['ETHOS_CHECK_DSN', 'PGOPTIONS', 'MYSQL_PWD'])).not.toThrow();
  });
});

describe('buildUtilityArgs', () => {
  const args = buildUtilityArgs({
    image: IMAGE,
    script: 'true',
    containerName: 'ethos-verify-util-x',
    workspaceHostPath: '/work/repo',
    memoryMb: 256,
    diskMb: 0,
    uid: 1000,
    gid: 1000,
  });

  it('has no network, a read-only /src and nothing else mounted', () => {
    expect(args[args.indexOf('--network') + 1]).toBe('none');
    expect(mounts(args)).toEqual(['/work/repo:/src:ro']);
    expect(args).toContain('--rm');
    expect(args).toContain('--cap-drop');
  });

  it('carries no secrets or env beyond HOME', () => {
    const env = args.flatMap((a, i) => (args[i - 1] === '-e' ? [a] : []));
    expect(env).toEqual(['HOME=/home/sandbox']);
  });
});

describe('gitDisplayScript', () => {
  const script = gitDisplayScript('a'.repeat(40));
  it('neutralises worker-controlled git config where git allows it', () => {
    expect(script).toContain('GIT_CONFIG_NOSYSTEM=1');
    expect(script).toContain('GIT_CONFIG_GLOBAL=/dev/null');
    expect(script).toContain('core.fsmonitor=false');
    expect(script).toContain('core.hooksPath=/dev/null');
    expect(script).toContain('core.attributesFile=/dev/null');
    expect(script).toContain('--no-ext-diff');
    expect(script).toContain('--no-textconv');
    expect(script).toContain('GIT_NO_REPLACE_OBJECTS=1');
  });
});

describe('checkContainerName', () => {
  it('follows ethos-verify-<goalId8>-<n>-<checkId>-<random> with a docker-safe charset', () => {
    expect(checkContainerName(plan(), 'abc123')).toBe('ethos-verify-goal-123-2-unit-abc123');
    expect(checkContainerName(plan({ goalId: 'we!rd/id', checkId: 'a_b' }))).toMatch(
      /^ethos-verify-[A-Za-z0-9_.-]+-2-a_b-[0-9a-f]{10}$/,
    );
  });

  it('is unique per call so concurrent runs of one check never share a container', () => {
    expect(checkContainerName(plan())).not.toBe(checkContainerName(plan()));
  });
});

describe('DockerCheckSandbox construction (M27: uid and gid are pinned separately)', () => {
  const deps = (uid: number, gid: number) => ({
    storage: {} as never,
    stagingRoot: '/tmp/s',
    memoryMb: 256,
    diskMb: 0,
    uid,
    gid,
    logger: {} as never,
    image: IMAGE,
  });
  it('uid 0 with a non-zero gid is refused', () => {
    expect(() => new DockerCheckSandbox(deps(0, 1000))).toThrow(/uid/);
  });
  it('gid 0 with a non-zero uid is refused', () => {
    expect(() => new DockerCheckSandbox(deps(1000, 0))).toThrow(/gid/);
  });
  it('a negative or fractional id is refused', () => {
    expect(() => new DockerCheckSandbox(deps(-1, 1000))).toThrow(/uid/);
    expect(() => new DockerCheckSandbox(deps(1000, 1.5))).toThrow(/gid/);
  });
  it('non-root ids are accepted', () => {
    expect(() => new DockerCheckSandbox(deps(1000, 1000))).not.toThrow();
  });
});

describe('assertEnvNames (M2: names that steer the docker CLI, Go runtime or bash)', () => {
  it.each([
    'GODEBUG',
    'GOTRACEBACK',
    'SSL_CERT_FILE',
    'SSL_CERT_DIR',
    'SSL_CERT_ANYTHING',
    'SHELLOPTS',
    'BASHOPTS',
    'PS4',
    'POSIXLY_CORRECT',
    'GCONV_PATH',
    'GLOBIGNORE',
    'LOCPATH',
    'BASH_ENV',
    'ENV',
    'LD_PRELOAD',
    'ld_library_path',
  ])('%s is refused', (name) => {
    expect(() => assertEnvNames([name])).toThrow(/not an allowed environment variable name/);
  });
  it('ordinary names are fine', () => {
    expect(() => assertEnvNames(['ETHOS_CHECK_DSN', 'API_KEY'])).not.toThrow();
  });
});

describe('DockerCheckSandbox limits are validated at construction', () => {
  const base = {
    storage: {} as never,
    stagingRoot: '/tmp/s',
    memoryMb: 256,
    diskMb: 0,
    uid: 1000,
    gid: 1000,
    logger: {} as never,
    image: IMAGE,
  };
  const keys = [
    'listingBytes',
    'fileBytes',
    'preludeTimeoutMs',
    'cpTimeoutMs',
    'utilityTimeoutMs',
    'junitBytes',
  ] as const;
  it.each(keys)('%s rejects zero, negative, fractional and non-finite values', (k) => {
    for (const v of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(() => new DockerCheckSandbox({ ...base, limits: { [k]: v } })).toThrow(new RegExp(k));
    }
  });
  it.each(['preludeTimeoutMs', 'cpTimeoutMs', 'utilityTimeoutMs'] as const)(
    '%s above 2^31-1 ms (Node would clamp it to 1 ms) is refused',
    (k) => {
      expect(() => new DockerCheckSandbox({ ...base, limits: { [k]: 2 ** 31 } })).toThrow(
        new RegExp(k),
      );
      expect(() => new DockerCheckSandbox({ ...base, limits: { [k]: 2 ** 31 - 1 } })).not.toThrow();
    },
  );
  it.each(['listingBytes', 'fileBytes', 'junitBytes'] as const)(
    '%s above Number.MAX_SAFE_INTEGER (find cannot parse 1e21) is refused (Q5)',
    (k) => {
      for (const v of [1e21, Number.MAX_SAFE_INTEGER + 2, 2 ** 60]) {
        expect(() => new DockerCheckSandbox({ ...base, limits: { [k]: v } })).toThrow(
          new RegExp(k),
        );
      }
      expect(
        () => new DockerCheckSandbox({ ...base, limits: { [k]: Number.MAX_SAFE_INTEGER } }),
      ).not.toThrow();
    },
  );
  it('ordinary limits are accepted', () => {
    expect(
      () =>
        new DockerCheckSandbox({
          ...base,
          limits: { listingBytes: 1024, fileBytes: 1024, preludeTimeoutMs: 5000 },
        }),
    ).not.toThrow();
  });
});

describe('causeForPrelude (P26: only the exit code and the timeout decide)', () => {
  const pre = (exitCode: number | null, timedOut = false) => ({ exitCode, timedOut });
  it('maps our own exit codes', () => {
    expect(causeForPrelude(pre(96))).toBe('workspace');
    expect(causeForPrelude(pre(95))).toBe('workspace');
    expect(causeForPrelude(pre(PRELUDE_NOSPACE))).toBe('limit');
    expect(causeForPrelude(pre(null, true))).toBe('limit');
    expect(causeForPrelude(pre(137, true))).toBe('limit');
  });
  it('docker or shell failures are infra', () => {
    for (const c of [1, 2, 125, 126, 127, 137, null]) expect(causeForPrelude(pre(c))).toBe('infra');
  });
});

describe('the prelude script', () => {
  it('probes the container layer on a failure and has no stderr-reading branch', () => {
    expect(SNAPSHOT_PRELUDE).toContain(`exit ${PRELUDE_NOSPACE}`);
    expect(SNAPSHOT_PRELUDE).toContain('/out/.ethos-space-probe');
    expect(SNAPSHOT_PRELUDE).not.toContain('No space left');
  });
});

describe('setupExecArgs (the prelude and root mkdir run under env -i)', () => {
  it('clears the environment the check declared, keeping only PATH', () => {
    const args = setupExecArgs('c1', 'echo hi', false);
    expect(args.slice(0, 2)).toEqual(['exec', 'c1']);
    expect(args.slice(2, 6)).toEqual(['env', '-i', 'PATH=/usr/local/bin:/usr/bin:/bin', 'bash']);
    expect(args.slice(-2)).toEqual(['-c', 'echo hi']);
    const root = setupExecArgs('c1', 'echo hi', true);
    expect(root.slice(0, 4)).toEqual(['exec', '-u', '0:0', 'c1']);
    expect(root.slice(4, 6)).toEqual(['env', '-i']);
  });
});

describe('cliEnv (M6c: only the docker CLI base env of the host reaches docker)', () => {
  it('forwards PATH, HOME, DOCKER_* and XDG_RUNTIME_DIR, nothing else of the host env', () => {
    vi.stubEnv('ETHOS_LEAK_PROBE', 'secret');
    vi.stubEnv('AWS_SECRET_ACCESS_KEY', 'secret');
    vi.stubEnv('DOCKER_HOST', 'unix:///x.sock');
    try {
      const env = cliEnv({ API_KEY: 'v' });
      expect(env.ETHOS_LEAK_PROBE).toBeUndefined();
      expect(env.AWS_SECRET_ACCESS_KEY).toBeUndefined();
      expect(env.DOCKER_HOST).toBe('unix:///x.sock');
      expect(env.PATH).toBe(process.env.PATH);
      expect(env.API_KEY).toBe('v');
    } finally {
      vi.unstubAllEnvs();
    }
  });
});

describe('the freeze exec (P19 amendment: stop every check process before outputs are read)', () => {
  it('runs as the check uid under env -i, never root', () => {
    const args = freezeExecArgs('c1', 1000, 2000);
    expect(args.slice(0, 4)).toEqual(['exec', '-u', '1000:2000', 'c1']);
    expect(args.slice(4, 8)).toEqual(['env', '-i', 'PATH=/usr/local/bin:/usr/bin:/bin', 'bash']);
    expect(args.slice(-2)).toEqual(['-c', FREEZE_SCRIPT]);
  });
  it('kills every process of the uid, waits until none is left, and reports exit 97 otherwise', () => {
    expect(FREEZE_SCRIPT).toContain('kill -KILL -1');
    expect(FREEZE_SCRIPT).toContain('/proc/');
    expect(FREEZE_SCRIPT).toContain(`exit ${FREEZE_UNSETTLED}`);
    expect(FREEZE_UNSETTLED).toBe(97);
  });
  // D1 rule 12: a freezer that must fork can be starved of pids by the worker (zombies under a PID 1 that
  // never reaps), so the kill comes first and the script forks nothing: bash builtins and $EUID only.
  it('kills FIRST and forks nothing itself (no id, no sleep)', () => {
    expect(FREEZE_SCRIPT.trimStart().startsWith('kill -KILL -1')).toBe(true);
    expect(FREEZE_SCRIPT).toContain('$EUID');
    expect(FREEZE_SCRIPT).not.toMatch(/\$\((?!\()|`|\bid -u\b|\bsleep\b/);
  });
});
