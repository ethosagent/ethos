// P6: the production docker bindings for a `local` deploy. Enforcers: `createDockerHostExec`,
// `createComposeConfigExec`, `bindLocalDeployPorts` and `prepareDockerConfigDir`
// (mission-docker-host.ts). Real tools (`createDeployTool`) over the real bindings and a FAKE spawn
// and a FAKE box, so the argv and env each side sees are the ones the deploy builders produced.
import { EventEmitter } from 'node:events';
import { chmodSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { createDeployTool } from '@ethosagent/tools-missions';
import type { ExecChunk } from '@ethosagent/types';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { UNBOUND_DEPLOY } from '../mission-act-wiring';
import {
  bindLocalDeployPorts,
  createComposeConfigExec,
  createDockerHostExec,
  type DockerSpawn,
  prepareDockerConfigDir,
} from '../mission-docker-host';

interface Spawned {
  cmd: string;
  args: string[];
  opts: { env?: Record<string, string>; shell?: unknown; cwd?: string };
  stdin: string;
}

/** A fake `spawn`: records the call and the stdin bytes, answers `reply(args)`. */
function fakeSpawn(reply: (args: string[]) => { code: number; out?: string; err?: string }) {
  const spawned: Spawned[] = [];
  const spawn: DockerSpawn = (cmd, args, opts) => {
    const child = new EventEmitter() as EventEmitter & {
      stdin: PassThrough;
      stdout: PassThrough;
      stderr: PassThrough;
      kill: () => void;
    };
    child.stdin = new PassThrough();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.kill = () => child.emit('close', null);
    const rec: Spawned = { cmd, args: [...args], opts: opts as Spawned['opts'], stdin: '' };
    spawned.push(rec);
    child.stdin.on('data', (b: Buffer) => {
      rec.stdin += b.toString();
    });
    child.stdin.on('end', () => {
      const r = reply(rec.args);
      child.stdout.end(r.out ?? '');
      child.stderr.end(r.err ?? '');
      setImmediate(() => child.emit('close', r.code));
    });
    return child as never;
  };
  return { spawn, spawned };
}

const OPTS = {
  cwd: '/work',
  workspaceKey: 'goal:g1',
  missionId: 'm1',
  env: {},
} as const;

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'docker-host-'));
});
afterEach(() => {
  // the config dirs are read-only by design; make them removable again
  for (const sub of ['cfg', 'docker-config']) {
    try {
      chmodSync(join(dir, sub), 0o755);
    } catch {
      // not created
    }
  }
  rmSync(dir, { recursive: true, force: true });
});

describe('createDockerHostExec', () => {
  const make = (reply: Parameters<typeof fakeSpawn>[0] = () => ({ code: 0, out: 'ok' })) => {
    const f = fakeSpawn(reply);
    const exec = createDockerHostExec({
      spawn: f.spawn,
      bin: '/usr/local/bin/docker',
      path: '/usr/local/bin:/usr/bin:/bin',
      configDir: '/cfg',
      timeoutMs: 200,
    });
    return { ...f, exec };
  };

  it('spawns the resolved binary with an env of exactly PATH and DOCKER_CONFIG, and no shell', async () => {
    const { exec, spawned } = make();
    const r = await exec(['ps', '-a', '-q'], { ...OPTS, env: { LEAK: '1', PATH: '/evil' } });
    expect(r).toEqual({ code: 0, stdout: 'ok', stderr: '' });
    expect(spawned).toHaveLength(1);
    expect(spawned[0]?.cmd).toBe('/usr/local/bin/docker');
    expect(spawned[0]?.args).toEqual(['ps', '-a', '-q']);
    expect(spawned[0]?.opts.env).toEqual({
      PATH: '/usr/local/bin:/usr/bin:/bin',
      DOCKER_CONFIG: '/cfg',
    });
    expect(spawned[0]?.opts.shell).toBeFalsy();
  });

  it('delivers stdin and passes argv words through unchanged (no splitting, no quoting)', async () => {
    const { exec, spawned } = make();
    await exec(['compose', '-f', '-', 'up'], { ...OPTS, stdin: '{"services":{}}' });
    expect(spawned[0]?.stdin).toBe('{"services":{}}');
    const weird = 'a b;$(touch x)';
    await exec(['inspect', weird], OPTS);
    expect(spawned[1]?.args).toEqual(['inspect', weird]);
  });

  it('refuses a first word that is not a deploy-local subcommand, without spawning', async () => {
    const { exec, spawned } = make();
    for (const argv of [['-H', 'tcp://evil', 'ps'], ['run', 'x'], ['--context', 'x'], []]) {
      expect(await exec(argv, OPTS)).toMatchObject({ code: 126, stderr: 'argv_refused' });
    }
    expect(spawned).toHaveLength(0);
  });

  it('returns a non-zero code, never throws; a hung docker is killed at the timeout', async () => {
    const bad = make(() => ({ code: 2, err: 'boom' }));
    expect(await bad.exec(['ps'], OPTS)).toEqual({ code: 2, stdout: '', stderr: 'boom' });
    const hang = createDockerHostExec({
      spawn: () => {
        const child = new EventEmitter() as EventEmitter & Record<string, unknown>;
        child.stdin = new PassThrough();
        child.stdout = new PassThrough();
        child.stderr = new PassThrough();
        child.kill = () => child.emit('close', null);
        return child as never;
      },
      bin: '/d',
      path: '/bin',
      configDir: '/cfg',
      timeoutMs: 20,
    });
    expect(await hang(['ps'], OPTS)).toMatchObject({ code: 124, stderr: 'docker_timeout' });
    const boom = createDockerHostExec({
      spawn: () => {
        throw new Error('ENOENT');
      },
      bin: '/d',
      path: '/bin',
      configDir: '/cfg',
    });
    expect(await boom(['ps'], OPTS)).toMatchObject({ code: 127 });
  });
});

describe('createComposeConfigExec', () => {
  it('runs `docker <argv>` in the mission box under the workspace key, with the given env', async () => {
    const seen: Array<{ key: string; cmd: string; opts: Record<string, unknown> }> = [];
    const chunks = async function* (): AsyncGenerator<ExecChunk> {
      yield { stream: 'stdout', data: '{"name":"x"}' } as ExecChunk;
      yield { stream: 'exit', code: 0 } as ExecChunk;
    };
    const exec = createComposeConfigExec({
      managerFor: async (missionId) =>
        missionId === 'm1'
          ? ({
              capabilities: {},
              exec: async (key: string, cmd: string, opts: Record<string, unknown>) => {
                seen.push({ key, cmd, opts });
                return { chunks: chunks() };
              },
            } as never)
          : null,
    });
    const r = await exec(['compose', '-p', 'p', 'config', '--format', 'json'], OPTS);
    expect(r).toEqual({ code: 0, stdout: '{"name":"x"}', stderr: '' });
    expect(seen[0]?.key).toBe('goal:g1');
    expect(seen[0]?.cmd).toBe("'docker' 'compose' '-p' 'p' 'config' '--format' 'json'");
    expect(seen[0]?.opts).toMatchObject({ cwd: '/work', env: {} });
    expect(await exec(['compose', 'config'], { ...OPTS, missionId: 'other' })).toMatchObject({
      code: 126,
      stderr: 'mission_box_unavailable',
    });
  });
});

describe('prepareDockerConfigDir', () => {
  it('creates an empty config.json in a read-only directory', () => {
    const d = join(dir, 'docker-config');
    prepareDockerConfigDir(d);
    expect(readFileSync(join(d, 'config.json'), 'utf8')).toBe('{}\n');
    expect(statSync(d).mode & 0o222).toBe(0);
    expect(statSync(join(d, 'config.json')).mode & 0o222).toBe(0);
    prepareDockerConfigDir(d); // idempotent over an existing read-only dir
  });
});

describe('bindLocalDeployPorts', () => {
  const boxes = { managerFor: async () => null };
  const bind = (over: Partial<Parameters<typeof bindLocalDeployPorts>[0]> = {}) =>
    bindLocalDeployPorts({
      provider: 'sandbox-docker',
      boxes,
      configDir: join(dir, 'cfg'),
      pathEnv: '/usr/bin:/bin',
      which: (name, path) =>
        name === 'docker' && path === '/usr/bin:/bin' ? '/usr/bin/docker' : null,
      spawn: fakeSpawn(() => ({ code: 0 })).spawn,
      ...over,
    });

  it('binds only for the docker sandbox provider with a docker binary found on the FIXED path', () => {
    expect(bind()).toMatchObject({ dockerHostBound: true });
    expect(bind({ provider: 'docker' })).toMatchObject({ dockerHostBound: true });
    for (const provider of [undefined, 'local', 'sandbox-ssh', 'e2b']) {
      expect(bind({ provider })).toBeNull();
    }
    expect(bind({ which: () => null })).toBeNull();
  });

  it('a missing docker binary keeps UNBOUND: the deploy tool refuses no_docker_host', async () => {
    const ports = bind({ which: () => null }) ?? UNBOUND_DEPLOY;
    const tool = createDeployTool({
      ...ports,
      ledger: {
        run: async () => {
          throw new Error('must not record');
        },
        actions: async () => [],
      },
      resolveMission: () => ({ missionId: 'm1', goalId: 'g1' }),
      levelOf: async () => 3,
      budget: { hold: async () => ({ ok: true }) } as never,
    } as never);
    const r = await tool.execute(
      { target: 'local', compose: 'docker-compose.yml', port: 3000 } as never,
      {
        sessionId: 's',
        sessionKey: 'goal:g1:1',
        platform: 'test',
        workingDir: '/work',
        currentTurn: 0,
        messageCount: 0,
        abortSignal: new AbortController().signal,
        emit: () => undefined,
        resultBudgetChars: 80_000,
      },
    );
    expect(r).toMatchObject({ ok: false, error: expect.stringContaining('no_docker_host') });
  });

  it('routes `config` to the box and everything else to the host, over the real bindings', async () => {
    const f = fakeSpawn(() => ({ code: 0, out: '' }));
    const boxCmds: string[] = [];
    const ports = bindLocalDeployPorts({
      provider: 'sandbox-docker',
      boxes: {
        managerFor: async () =>
          ({
            capabilities: {},
            exec: async (_k: string, cmd: string) => {
              boxCmds.push(cmd);
              return {
                chunks: (async function* () {
                  yield { stream: 'exit', code: 0 } as ExecChunk;
                })(),
              };
            },
          }) as never,
      },
      configDir: join(dir, 'cfg'),
      pathEnv: '/usr/bin:/bin',
      which: () => '/usr/bin/docker',
      spawn: f.spawn,
    });
    expect(ports).not.toBeNull();
    await ports?.composeConfigExec(['compose', 'config'], OPTS);
    await ports?.dockerHostExec(['compose', 'up'], { ...OPTS, stdin: 'x' });
    expect(boxCmds).toEqual(["'docker' 'compose' 'config'"]);
    expect(f.spawned.map((s) => s.args)).toEqual([['compose', 'up']]);
    expect(f.spawned[0]?.opts.env).toEqual({
      PATH: '/usr/bin:/bin',
      DOCKER_CONFIG: join(dir, 'cfg'),
    });
  });
});
