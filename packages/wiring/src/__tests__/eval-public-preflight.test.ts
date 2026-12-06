// `publicSuitePreflight` (plan 02b D9, O8a): every refusal comes before `onStart` and leaves no
// `eval_runs` row. Driven through `runEvalSuiteWith`, so the call site is pinned too.

import { existsSync } from 'node:fs';
import { evalsDbPath, SQLiteEvalStore } from '@ethosagent/eval-store';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SWEBENCH_HARNESS_IMAGE } from '../eval-public-import';
import { publicRunActive } from '../eval-public-runs';
import { isPublicPreflightRefusal, publicSuitePreflight } from '../eval-public-suites';
import { runEvalSuiteWith } from '../eval-run';
import { writeImportedPublicSuite } from './eval-public-fixtures';
import {
  config,
  dataDir,
  env,
  fixtureAfterEach,
  fixtureBeforeEach,
  spec,
} from './run-eval-suite-fixtures';

beforeEach(fixtureBeforeEach);
afterEach(fixtureAfterEach);

const allowed = { evalSuite: { public: { swebenchVerified: { allowDockerSocket: true } } } };
const PUBLISHED = `ethosagent/eval-swebench-harness@sha256:${'1'.repeat(64)}`;
const context =
  (stdout: string, exitCode = 0) =>
  async () => ({ exitCode, stdout, stderr: '' });
const LOCAL_CONTEXT = context('unix:///var/run/docker.sock\n');
const up = async () => ({ isAvailable: () => true, contextEndpoint: LOCAL_CONTEXT });
const down = async () => ({ isAvailable: () => false, contextEndpoint: LOCAL_CONTEXT });
const withContext = (endpoint: ReturnType<typeof context>) => async () => ({
  isAvailable: () => true,
  contextEndpoint: endpoint,
});

describe('publicSuitePreflight', () => {
  const base = {
    config: allowed,
    suiteIds: ['swebench-verified'],
    sandbox: up,
    dockerHost: undefined,
    platform: 'darwin' as const,
  };

  it('passes when every condition holds, and ignores runs with no public suite', async () => {
    await expect(
      publicSuitePreflight({ ...base, harnessImage: PUBLISHED }),
    ).resolves.toBeUndefined();
    await expect(
      publicSuitePreflight({ ...base, config: {}, suiteIds: ['engineer'], sandbox: down }),
    ).resolves.toBeUndefined();
  });

  it.each([
    ['allowDockerSocket false', { config: {} }, /allowDockerSocket: true/],
    [
      'the placeholder harness digest',
      { harnessImage: SWEBENCH_HARNESS_IMAGE },
      /not published yet/,
    ],
    ['Docker unavailable', { sandbox: down, harnessImage: PUBLISHED }, /Docker is not available/],
    [
      'a non-default DOCKER_HOST',
      { dockerHost: 'tcp://10.0.0.1:2375', harnessImage: PUBLISHED },
      /DOCKER_HOST is tcp:\/\/10\.0\.0\.1:2375/,
    ],
    [
      'a rootless DOCKER_HOST',
      { dockerHost: 'unix:///run/user/1000/docker.sock', harnessImage: PUBLISHED },
      /default local socket/,
    ],
    [
      'a remote docker context endpoint',
      { sandbox: withContext(context('tcp://10.0.0.1:2376\n')), harnessImage: PUBLISHED },
      /docker context endpoint is tcp:\/\/10\.0\.0\.1:2376/,
    ],
    [
      'an ssh docker context endpoint',
      { sandbox: withContext(context('ssh://me@box\n')), harnessImage: PUBLISHED },
      /not a local unix socket/,
    ],
    [
      'an unreadable docker context',
      { sandbox: withContext(context('', 1)), harnessImage: PUBLISHED },
      /cannot read the active docker context/,
    ],
  ])('refuses %s, marked as a pre-flight refusal', async (_name, over, re) => {
    const err = await publicSuitePreflight({ ...base, ...over }).catch((e: unknown) => e);
    expect(err).toMatchObject({ code: 'INVALID_INPUT', cause: expect.stringMatching(re) });
    expect(isPublicPreflightRefusal(err)).toBe(true);
  });

  it('accepts a local unix-socket docker context, and skips it when DOCKER_HOST is set', async () => {
    const colimaLike = vi.fn(context('unix:///Users/me/.docker/run/docker.sock'));
    await expect(
      publicSuitePreflight({ ...base, sandbox: withContext(colimaLike), harnessImage: PUBLISHED }),
    ).resolves.toBeUndefined();
    expect(colimaLike).toHaveBeenCalledTimes(1);
    const remote = vi.fn(context('tcp://10.0.0.1:2376'));
    await expect(
      publicSuitePreflight({
        ...base,
        sandbox: withContext(remote),
        dockerHost: 'unix:///var/run/docker.sock',
        harnessImage: PUBLISHED,
      }),
    ).resolves.toBeUndefined();
    expect(remote).not.toHaveBeenCalled();
  });

  it('an INVALID_INPUT that is not a pre-flight refusal is not marked', () => {
    expect(isPublicPreflightRefusal(new Error('x'))).toBe(false);
    expect(isPublicPreflightRefusal({ details: { refusal: 'public-preflight' } })).toBe(false);
  });

  it('refuses Linux before probing Docker (cap-drop ALL root cannot write the grading dir)', async () => {
    const sandbox = vi.fn(up);
    await expect(
      publicSuitePreflight({ ...base, sandbox, platform: 'linux', harnessImage: PUBLISHED }),
    ).rejects.toMatchObject({
      code: 'INVALID_INPUT',
      cause: expect.stringMatching(/not supported on Linux yet.*cannot write the grading dir/),
      action: expect.stringMatching(/follow-up/),
    });
    expect(sandbox).not.toHaveBeenCalled();
  });

  it('refuses Linux through runEvalSuiteWith before onStart', async () => {
    writeImportedPublicSuite(dataDir, 2);
    const onStart = vi.fn();
    await expect(
      runEvalSuiteWith(
        { ...config, ...allowed },
        spec({ suites: ['swebench-verified'], split: 'all' }),
        env({ onStart, platform: 'linux', harnessImage: PUBLISHED }),
      ),
    ).rejects.toThrow(/not supported on Linux yet/);
    expect(onStart).not.toHaveBeenCalled();
  });

  it('takes the default unix socket as DOCKER_HOST', async () => {
    await expect(
      publicSuitePreflight({
        ...base,
        dockerHost: 'unix:///var/run/docker.sock',
        harnessImage: PUBLISHED,
      }),
    ).resolves.toBeUndefined();
  });

  it('does not probe Docker for a refusal that needs none', async () => {
    const sandbox = vi.fn(up);
    await expect(publicSuitePreflight({ ...base, config: {}, sandbox })).rejects.toThrow();
    expect(sandbox).not.toHaveBeenCalled();
  });
});

describe('runEvalSuiteWith public pre-flight', () => {
  it.each([
    ['allowDockerSocket false', {}, undefined, /allowDockerSocket/],
    ['the placeholder harness digest', allowed, undefined, /not published yet/],
  ])('refuses %s before onStart with no store row', async (_n, cfg, dockerHost, re) => {
    writeImportedPublicSuite(dataDir, 2);
    const onStart = vi.fn();
    await expect(
      runEvalSuiteWith(
        { ...config, ...cfg },
        spec({ suites: ['swebench-verified'], split: 'all' }),
        env({ onStart, ...(dockerHost !== undefined ? { dockerHost } : {}) }),
      ),
    ).rejects.toMatchObject({ code: 'INVALID_INPUT', cause: expect.stringMatching(re) });
    expect(onStart).not.toHaveBeenCalled();
    if (existsSync(evalsDbPath(dataDir))) {
      const store = new SQLiteEvalStore(evalsDbPath(dataDir));
      expect(store.latestRun('swebench-verified', {})).toBeUndefined();
      store.close();
    }
  });

  it('refuses a public suite that is not imported before onStart', async () => {
    const onStart = vi.fn();
    await expect(
      runEvalSuiteWith(
        { ...config, ...allowed },
        spec({ suites: ['swebench-verified'] }),
        env({ onStart }),
      ),
    ).rejects.toThrow(/not imported/);
    expect(onStart).not.toHaveBeenCalled();
  });
});

// The re-import guard (`markPublicRunActive`) covers the whole run: it is taken before the suite
// is loaded and released on every exit, a pre-flight refusal included.
describe('the public run mark spans load and pre-flight', () => {
  const watched = (seen: boolean[]) =>
    new Proxy(env().storage, {
      get(target, prop) {
        const value = Reflect.get(target, prop);
        if (typeof value !== 'function') return value;
        return (...args: unknown[]) => {
          seen.push(publicRunActive('swebench-verified'));
          return Reflect.apply(value, target, args);
        };
      },
    });

  it('is marked while the suite loads, and released after a pre-flight refusal', async () => {
    writeImportedPublicSuite(dataDir);
    const seen: boolean[] = [];
    // allowDockerSocket is off: the pre-flight refuses after the suite loaded.
    const err = await runEvalSuiteWith(
      config,
      spec({ suites: ['swebench-verified'], split: 'all' }),
      {
        ...env(),
        storage: watched(seen),
      },
    ).catch((e: unknown) => e);
    expect(isPublicPreflightRefusal(err)).toBe(true);
    expect(seen.length).toBeGreaterThan(0);
    expect(seen.every(Boolean)).toBe(true);
    expect(publicRunActive('swebench-verified')).toBe(false);
  });

  it('is released when the suite is not imported', async () => {
    const seen: boolean[] = [];
    await expect(
      runEvalSuiteWith(config, spec({ suites: ['swebench-verified'], split: 'all' }), {
        ...env(),
        storage: watched(seen),
      }),
    ).rejects.toThrow(/not imported/);
    expect(seen.every(Boolean)).toBe(true);
    expect(publicRunActive('swebench-verified')).toBe(false);
  });
});
