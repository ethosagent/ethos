// The real facade over `@daytona/sdk`, with the SDK module mocked (no network). Pins what this
// adapter controls: the client is built with the vault key as the ONLY option, so an ambient
// DAYTONA_API_KEY / DAYTONA_TARGET / DAYTONA_API_URL in the host env is never what the adapter
// passes (the SDK's own rule, an explicit key over the env, is dist/esm/v0/Daytona.js:168-195).
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createDaytonaClient } from '../client';

const sdk = vi.hoisted(() => {
  const seen: Array<{ method: string; args: unknown[] }> = [];
  const configs: unknown[] = [];
  const box = (id: string, state = 'started') => ({
    id,
    state,
    target: 'us',
    labels: { a: 'b' },
    createdAt: '2026-11-29T00:00:00Z',
    sandboxClass: 'linux-vm',
    process: {
      executeCommand: async (...args: unknown[]) => {
        seen.push({ method: 'executeCommand', args });
        if (args[0] === 'bad-shape') return { nope: true };
        return { exitCode: args[0] === 'false' ? 1 : 0, result: 'out\n' };
      },
    },
    fs: {
      downloadFile: async (...args: unknown[]) => {
        seen.push({ method: 'downloadFile', args });
        if (args[0] === '/gone') {
          throw Object.assign(new Error('gone'), { name: 'DaytonaNotFoundError' });
        }
        if (args[0] === '/nofile') {
          throw Object.assign(new Error('nofile'), { name: 'DaytonaFileNotFoundError' });
        }
        return Buffer.from('hi');
      },
      uploadFile: async (...args: unknown[]) => seen.push({ method: 'uploadFile', args }),
    },
    start: async (...a: unknown[]) => seen.push({ method: 'start', args: [id, ...a] }),
    stop: async (...a: unknown[]) => seen.push({ method: 'stop', args: [id, ...a] }),
    pause: async (...a: unknown[]) => seen.push({ method: 'pause', args: [id, ...a] }),
    delete: async (...a: unknown[]) => seen.push({ method: 'delete', args: [id, ...a] }),
    setAutostopInterval: async (...a: unknown[]) => seen.push({ method: 'setAutostop', args: a }),
    setAutoPauseInterval: async (...a: unknown[]) => seen.push({ method: 'setAutoPause', args: a }),
    refreshActivity: async () => seen.push({ method: 'refreshActivity', args: [id] }),
    createSnapshot: async (...a: unknown[]) => seen.push({ method: 'createSnapshot', args: a }),
  });
  const v0 = {
    create: async (...args: unknown[]) => {
      seen.push({ method: 'create', args });
      return box('sbx-1');
    },
    get: async (id: string) => {
      seen.push({ method: 'get', args: [id] });
      return box(id);
    },
    async *list(q: unknown) {
      seen.push({ method: 'list', args: [q] });
      yield box('p1');
      yield box('p2');
    },
  };
  class Daytona {
    constructor(config: unknown) {
      configs.push(config);
    }
    get v0() {
      return v0;
    }
  }
  return { seen, configs, Daytona };
});

vi.mock('@daytona/sdk', () => ({ Daytona: sdk.Daytona }));

const CONN = { apiKey: 'dtn_vault_key' };
const saved = { ...process.env };

beforeEach(() => {
  sdk.seen.length = 0;
  sdk.configs.length = 0;
  process.env.DAYTONA_API_KEY = 'garbage-from-env';
  process.env.DAYTONA_TARGET = 'evil';
  process.env.DAYTONA_API_URL = 'https://evil.example';
});
afterEach(() => {
  process.env = { ...saved };
});

const run = (cmd: string, extra: Record<string, unknown> = {}, c = createDaytonaClient(CONN)) =>
  c.run('sbx-9', cmd, {
    envs: { A: '1' },
    onStdout: () => undefined,
    onStderr: () => undefined,
    ...extra,
  });

describe('createDaytonaClient', () => {
  it('builds one SDK client with the vault key as its only option, never the env', async () => {
    const c = createDaytonaClient(CONN);
    await c.create({ snapshot: 's' });
    await c.get('sbx-1');
    await c.list({ a: 'b' });
    expect(sdk.configs).toEqual([{ apiKey: 'dtn_vault_key' }]);
    expect(JSON.stringify(sdk.seen)).not.toMatch(/garbage-from-env|evil/);
  });

  it('create sends the params as given and a create timeout; it reports the box info', async () => {
    const info = await createDaytonaClient(CONN).create({
      snapshot: 's',
      autoDeleteInterval: -1,
    });
    expect(sdk.seen[0]?.args).toEqual([
      { snapshot: 's', autoDeleteInterval: -1 },
      { timeout: 120 },
    ]);
    expect(info).toEqual({
      id: 'sbx-1',
      state: 'started',
      target: 'us',
      labels: { a: 'b' },
      createdAt: '2026-11-29T00:00:00Z',
      sandboxClass: 'linux-vm',
    });
  });

  it('a non-zero exit is a result, not a throw; the output goes to onStdout', async () => {
    const out: string[] = [];
    expect(await run('false', { onStdout: (d: string) => out.push(d) })).toEqual({ exitCode: 1 });
    expect(out).toEqual(['out\n']);
    expect(await run('true')).toEqual({ exitCode: 0 });
  });

  it('passes command, cwd, env and timeout in executeCommand order', async () => {
    await run('ls', { cwd: '/workspace', timeoutSeconds: 7 });
    expect(sdk.seen.find((s) => s.method === 'executeCommand')?.args).toEqual([
      'ls',
      '/workspace',
      { A: '1' },
      7,
    ]);
  });

  it('refuses a command result of the wrong shape as an error, not a guess', async () => {
    await expect(run('bad-shape')).rejects.toMatchObject({ code: 'unknown' });
  });

  it('an aborted signal rejects the call with its reason', async () => {
    const ac = new AbortController();
    ac.abort(new Error('stop now'));
    await expect(run('true', { signal: ac.signal })).rejects.toThrow('stop now');
  });

  it('reads and writes files as bytes', async () => {
    const c = createDaytonaClient(CONN);
    expect(new TextDecoder().decode(await c.readFile('sbx-9', '/a'))).toBe('hi');
    await c.writeFile('sbx-9', '/b', new Uint8Array([104, 105]));
    const up = sdk.seen.find((s) => s.method === 'uploadFile');
    expect(up?.args[1]).toBe('/b');
    expect(Buffer.isBuffer(up?.args[0])).toBe(true);
  });

  it('gets a handle once per box and reuses it', async () => {
    const c = createDaytonaClient(CONN);
    await run('true', {}, c);
    await c.readFile('sbx-9', '/a');
    await c.refreshActivity('sbx-9');
    expect(sdk.seen.filter((x) => x.method === 'get')).toHaveLength(1);
  });

  it('forgets a box on stop, pause, delete and a box-gone failure, so the cache stays bounded', async () => {
    const c = createDaytonaClient(CONN);
    const gets = () => sdk.seen.filter((x) => x.method === 'get').length;
    await c.readFile('sbx-9', '/a');
    expect(gets()).toBe(1);
    await c.stop('sbx-9');
    await c.readFile('sbx-9', '/a');
    expect(gets()).toBe(2);
    await c.pause('sbx-9');
    await c.readFile('sbx-9', '/a');
    expect(gets()).toBe(3);
    await c.delete('sbx-9');
    await c.readFile('sbx-9', '/a');
    expect(gets()).toBe(4);
    await expect(c.readFile('sbx-9', '/gone')).rejects.toThrow('gone');
    await c.readFile('sbx-9', '/a');
    expect(gets()).toBe(5);
    // A missing FILE is not a missing box: the handle is kept.
    await expect(c.readFile('sbx-9', '/nofile')).rejects.toThrow('nofile');
    await c.readFile('sbx-9', '/a');
    expect(gets()).toBe(5);
  });

  it('start re-reads the box, starts it with a timeout and keeps the handle', async () => {
    const c = createDaytonaClient(CONN);
    await c.start('sbx-9');
    expect(sdk.seen.map((s) => s.method)).toEqual(['get', 'start']);
    expect(sdk.seen[1]?.args).toEqual(['sbx-9', 120]);
    await c.readFile('sbx-9', '/a');
    expect(sdk.seen.filter((x) => x.method === 'get')).toHaveLength(1);
  });

  it('sets the stop or pause interval and takes snapshots by name', async () => {
    const c = createDaytonaClient(CONN);
    await c.setAutoInterval('sbx-9', 'stop', 5);
    await c.setAutoInterval('sbx-9', 'pause', 6);
    await c.createSnapshot('sbx-9', 'ethos-seed-x');
    expect(sdk.seen.filter((s) => s.method !== 'get').map((s) => [s.method, s.args])).toEqual([
      ['setAutostop', [5]],
      ['setAutoPause', [6]],
      ['createSnapshot', ['ethos-seed-x', 120]],
    ]);
  });

  it('list drains every box with the label filter', async () => {
    const out = await createDaytonaClient(CONN).list({ a: 'b' });
    expect(out).toHaveLength(2);
    expect(sdk.seen.find((s) => s.method === 'list')?.args[0]).toEqual({
      labels: { a: 'b' },
      limit: 100,
    });
  });
});
