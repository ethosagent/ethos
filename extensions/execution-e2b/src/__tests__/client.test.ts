// The real facade over the `e2b` SDK, with the SDK module mocked (no network).
// Pins what this adapter controls: every call carries the vault key and the
// endpoint explicitly, so an ambient E2B_API_KEY / E2B_DOMAIN / E2B_DEBUG in
// the host env is never what the SDK uses (the SDK's own rule, explicit over
// env, is `opts.apiKey || ConnectionConfig.apiKey` in e2b@2.64.0
// dist/index.mjs:1140).
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createE2BClient } from '../client';

const sdk = vi.hoisted(() => {
  const seen: Array<{ method: string; args: unknown[] }> = [];
  class CommandExitError extends Error {
    readonly exitCode: number;
    constructor(exitCode: number) {
      super(`exit ${exitCode}`);
      this.name = 'CommandExitError';
      this.exitCode = exitCode;
    }
  }
  const box = (sandboxId: string) => ({
    sandboxId,
    commands: {
      run: async (cmd: string, o: Record<string, unknown>) => {
        seen.push({ method: 'commands.run', args: [cmd, o] });
        const onStdout = o.onStdout;
        if (typeof onStdout === 'function') onStdout('out\n');
        if (o.background) {
          return {
            sendStdin: async (d: string) => seen.push({ method: 'sendStdin', args: [d] }),
            closeStdin: async () => seen.push({ method: 'closeStdin', args: [] }),
            wait: async () => ({ exitCode: 0, stdout: '', stderr: '' }),
          };
        }
        if (cmd === 'false') throw new CommandExitError(1);
        return { exitCode: 0, stdout: '', stderr: '' };
      },
    },
    files: {
      read: async (...args: unknown[]) => {
        seen.push({ method: 'files.read', args });
        if (args[0] === '/gone')
          throw Object.assign(new Error('gone'), { name: 'SandboxNotFoundError' });
        if (args[0] === '/nofile')
          throw Object.assign(new Error('nofile'), { name: 'FileNotFoundError' });
        return new Uint8Array([104, 105]);
      },
      write: async (...args: unknown[]) => seen.push({ method: 'files.write', args }),
    },
  });
  const Sandbox = {
    create: async (o: unknown) => {
      seen.push({ method: 'create', args: [o] });
      return box('sbx-1');
    },
    connect: async (id: string, o: unknown) => {
      seen.push({ method: 'connect', args: [id, o] });
      return box(id);
    },
    list: (o: unknown) => {
      seen.push({ method: 'list', args: [o] });
      let page = 0;
      return {
        get hasNext() {
          return page < 2;
        },
        nextItems: async () => {
          page++;
          return [{ sandboxId: `p${page}` }];
        },
      };
    },
    getInfo: async (...args: unknown[]) => {
      seen.push({ method: 'getInfo', args });
      return { sandboxId: 'x' };
    },
    kill: async (...args: unknown[]) => {
      seen.push({ method: 'kill', args });
      return true;
    },
    pause: async (...args: unknown[]) => {
      seen.push({ method: 'pause', args });
      return true;
    },
    setTimeout: async (...args: unknown[]) => seen.push({ method: 'setTimeout', args }),
    createSnapshot: async (...args: unknown[]) => {
      seen.push({ method: 'createSnapshot', args });
      return { snapshotId: 's1', names: [] };
    },
    deleteSnapshot: async (...args: unknown[]) => {
      seen.push({ method: 'deleteSnapshot', args });
      return true;
    },
  };
  return { seen, Sandbox, CommandExitError };
});

vi.mock('e2b', () => ({ Sandbox: sdk.Sandbox, CommandExitError: sdk.CommandExitError }));

const CONN = { apiKey: 'e2b_vault_key', domain: 'e2b.app' };
const EXPLICIT = {
  apiKey: 'e2b_vault_key',
  domain: 'e2b.app',
  apiUrl: 'https://api.e2b.app',
  debug: false,
};
const saved = { ...process.env };

beforeEach(() => {
  sdk.seen.length = 0;
  process.env.E2B_API_KEY = 'garbage-from-env';
  process.env.E2B_DOMAIN = 'evil.example';
  process.env.E2B_DEBUG = 'true';
});
afterEach(() => {
  process.env = { ...saved };
});

const run = (cmd: string, extra: Record<string, unknown> = {}) =>
  createE2BClient(CONN).run('sbx-9', cmd, {
    envs: { A: '1' },
    onStdout: () => undefined,
    onStderr: () => undefined,
    ...extra,
  });

describe('createE2BClient', () => {
  it('every SDK call carries the vault key and endpoint explicitly, never the env', async () => {
    const c = createE2BClient(CONN);
    await c.create({ template: 'base' });
    await c.connect('sbx-1', { timeoutMs: 1000 });
    await c.pause('sbx-1', { mode: 'full', strict: true });
    await c.setTimeout('sbx-1', 5);
    await c.kill('sbx-1');
    await c.getInfo('sbx-1');
    await c.list({ metadata: { a: 'b' }, state: ['running'] });
    await c.createSnapshot('sbx-1', { mode: 'filesystem' });
    await c.deleteSnapshot('snap-1');
    for (const call of sdk.seen) {
      const opts = call.args.find((a) => typeof a === 'object' && a !== null && 'apiKey' in a);
      expect(opts, call.method).toMatchObject(EXPLICIT);
    }
    expect(JSON.stringify(sdk.seen)).not.toMatch(/garbage-from-env|evil\.example/);
  });

  it('a non-zero exit is a result, not a throw', async () => {
    expect(await run('false')).toEqual({ exitCode: 1 });
    expect(await run('true')).toEqual({ exitCode: 0 });
  });

  it('streams output through the callbacks and keeps no copy (retainOutput: false)', async () => {
    const out: string[] = [];
    await run('true', { onStdout: (d: string) => out.push(d) });
    expect(out).toEqual(['out\n']);
    const call = sdk.seen.find((c) => c.method === 'commands.run');
    expect(call?.args[1]).toMatchObject({ envs: { A: '1' }, retainOutput: false });
  });

  it('stdin runs in the background, sends, closes, then waits', async () => {
    expect(await run('cat', { stdin: 'hello' })).toEqual({ exitCode: 0 });
    expect(sdk.seen.map((c) => c.method)).toEqual([
      'connect',
      'commands.run',
      'sendStdin',
      'closeStdin',
    ]);
    expect(sdk.seen[1]?.args[1]).toMatchObject({ background: true, stdin: true });
  });

  it('connects once per box and reuses the instance', async () => {
    const c = createE2BClient(CONN);
    await c.run('sbx-9', 'true', {
      envs: {},
      onStdout: () => undefined,
      onStderr: () => undefined,
    });
    await c.readFile('sbx-9', '/a');
    await c.writeFile('sbx-9', '/a', new Uint8Array([1]));
    expect(sdk.seen.filter((x) => x.method === 'connect')).toHaveLength(1);
    expect(sdk.seen.find((x) => x.method === 'files.read')?.args[1]).toEqual({ format: 'bytes' });
  });

  it('forgets a box on pause, kill and a box-gone failure, so the cache stays bounded', async () => {
    const c = createE2BClient(CONN);
    const connects = () => sdk.seen.filter((x) => x.method === 'connect').length;
    await c.readFile('sbx-9', '/a');
    expect(connects()).toBe(1);
    await c.pause('sbx-9', { mode: 'full', strict: true });
    await c.readFile('sbx-9', '/a');
    expect(connects()).toBe(2);
    await c.kill('sbx-9');
    await c.readFile('sbx-9', '/a');
    expect(connects()).toBe(3);
    await expect(c.readFile('sbx-9', '/gone')).rejects.toThrow('gone');
    await c.readFile('sbx-9', '/a');
    expect(connects()).toBe(4);
    // A missing FILE is not a missing box: the instance is kept.
    await expect(c.readFile('sbx-9', '/nofile')).rejects.toThrow('nofile');
    await c.readFile('sbx-9', '/a');
    expect(connects()).toBe(4);
  });

  it('list drains every page', async () => {
    expect(await createE2BClient(CONN).list({ metadata: {}, state: ['running'] })).toEqual([
      { sandboxId: 'p1' },
      { sandboxId: 'p2' },
    ]);
  });
});
