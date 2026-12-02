// The real facade over the `modal` SDK, with the SDK module mocked (no network). Pins what
// this adapter controls: the client is built with the vault tokens and environment explicitly
// (so an ambient MODAL_TOKEN_ID / MODAL_ENVIRONMENT is never what the SDK uses: explicit
// params replace the profile, modal@0.11.1 dist/index.js:79159), the exact SDK methods and
// argument orders used, and that a stdin pipe is always closed.
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createModalClient } from '../client';

const sdk = vi.hoisted(() => {
  const seen: Array<{ method: string; args: unknown[] }> = [];
  const log = (method: string, ...args: unknown[]) => seen.push({ method, args });
  const stream = (chunks: string[]) =>
    new ReadableStream<string>({
      start(c) {
        for (const x of chunks) c.enqueue(x);
        c.close();
      },
    });
  const sandbox = (sandboxId: string) => ({
    sandboxId,
    exec: async (argv: string[], p: unknown) => {
      log('exec', sandboxId, argv, p);
      const written: string[] = [];
      let closed = false;
      return {
        stdin: {
          getWriter: () => ({
            write: async (s: string) => {
              written.push(s);
              log('stdin.write', s);
            },
            close: async () => {
              closed = true;
              log('stdin.close');
            },
            releaseLock: () => undefined,
          }),
        },
        stdout: stream(['out-1', 'out-2']),
        stderr: stream(['err-1']),
        wait: async () => {
          log('wait', closed, written);
          return argv[2] === 'false' ? 1 : 0;
        },
      };
    },
    filesystem: {
      readBytes: async (...args: unknown[]) => {
        log('readBytes', ...args);
        return new Uint8Array([104, 105]);
      },
      writeBytes: async (...args: unknown[]) => {
        log('writeBytes', ...args);
      },
    },
    snapshotFilesystem: async (p: unknown) => {
      log('snapshotFilesystem', sandboxId, p);
      return { imageId: 'im-snap-1' };
    },
    terminate: async () => log('terminate', sandboxId),
    poll: async () => {
      log('poll', sandboxId);
      return null;
    },
    getTags: async () => ({ k: 'v' }),
  });
  const image = (tag: string, layers: string[][] = []) => ({
    tag,
    layers,
    dockerfileCommands: (cmds: string[]) => image(tag, [...layers, cmds]),
  });
  const ctor: Array<unknown> = [];
  class ModalClient {
    constructor(params: unknown) {
      ctor.push(params);
    }
    apps = {
      fromName: async (name: string, p: unknown) => {
        log('apps.fromName', name, p);
        return { appId: 'ap-1' };
      },
    };
    images = {
      fromRegistry: (tag: string) => {
        log('images.fromRegistry', tag);
        return image(tag);
      },
      fromId: async (id: string) => {
        log('images.fromId', id);
        if (id === 'im-gone') throw Object.assign(new Error('gone'), { name: 'NotFoundError' });
        return { imageId: id };
      },
      delete: async (id: string) => log('images.delete', id),
    };
    sandboxes = {
      create: async (...args: unknown[]) => {
        log('sandboxes.create', ...args);
        return sandbox('sb-1');
      },
      fromId: async (id: string) => sandbox(id),
      list: async function* (p: unknown) {
        log('sandboxes.list', p);
        yield sandbox('sb-a');
        yield sandbox('sb-b');
      },
    };
  }
  return { seen, ModalClient, ctor };
});

vi.mock('modal', () => ({ ModalClient: sdk.ModalClient }));

const conn = { tokenId: 'ak-1', tokenSecret: 'as-1', appName: 'the-app' };
const calls = (m: string) => sdk.seen.filter((c) => c.method === m);

beforeEach(() => {
  sdk.seen.length = 0;
  sdk.ctor.length = 0;
});

describe('createModalClient', () => {
  it('builds the SDK client with the vault tokens (and only a configured environment)', async () => {
    await createModalClient(conn).poll('sb-1');
    await createModalClient({ ...conn, environment: 'prod' }).poll('sb-1');
    expect(sdk.ctor).toEqual([
      { tokenId: 'ak-1', tokenSecret: 'as-1' },
      { tokenId: 'ak-1', tokenSecret: 'as-1', environment: 'prod' },
    ]);
  });

  it('creates under the named App (created if missing) from the default image plus tools layer', async () => {
    const c = createModalClient(conn);
    await c.create({
      image: { registry: 'debian:bookworm-slim', withTools: true },
      blockNetwork: true,
    });
    expect(calls('apps.fromName')[0]?.args).toEqual(['the-app', { createIfMissing: true }]);
    const [app, image, params] = calls('sandboxes.create')[0]?.args ?? [];
    expect(app).toEqual({ appId: 'ap-1' });
    expect(image).toMatchObject({ tag: 'debian:bookworm-slim' });
    expect((image as { layers: string[][] }).layers).toHaveLength(1);
    expect(params).toEqual({ blockNetwork: true });
  });

  it('a plain registry template gets no extra layer; an image id resolves through images.fromId', async () => {
    const c = createModalClient(conn);
    await c.create({ image: { registry: 'python:3.12', withTools: false } });
    const plain = calls('sandboxes.create')[0]?.args[1];
    expect(plain).toMatchObject({ tag: 'python:3.12', layers: [] });
    await c.create({ image: { imageId: 'im-7' } });
    expect(calls('images.fromId')[0]?.args).toEqual(['im-7']);
  });

  it('creating from a gone image id resolves once and reports imageGone without creating a box', async () => {
    const r = await createModalClient(conn).create({ image: { imageId: 'im-gone' } });
    expect(r).toEqual({ imageGone: 'im-gone' });
    expect(calls('images.fromId')).toHaveLength(1);
    expect(calls('sandboxes.create')).toHaveLength(0);
  });

  it('runs argv text-mode with env and workdir, streams both outputs, and always closes stdin', async () => {
    const out: string[] = [];
    const err: string[] = [];
    const r = await createModalClient(conn).run('sb-1', ['sh', '-c', 'x'], {
      env: { A: '1' },
      workdir: '/w',
      timeoutMs: 9,
      stdin: 'in',
      onStdout: (d) => out.push(d),
      onStderr: (d) => err.push(d),
    });
    expect(r).toEqual({ exitCode: 0 });
    expect(out).toEqual(['out-1', 'out-2']);
    expect(err).toEqual(['err-1']);
    expect(calls('exec')[0]?.args).toEqual([
      'sb-1',
      ['sh', '-c', 'x'],
      { mode: 'text', env: { A: '1' }, workdir: '/w', timeoutMs: 9 },
    ]);
    expect(calls('stdin.write')[0]?.args).toEqual(['in']);
    expect(calls('wait')[0]?.args).toEqual([true, ['in']]);
  });

  it('closes stdin without writing when none is given; a non-zero exit is a result', async () => {
    const r = await createModalClient(conn).run('sb-1', ['sh', '-c', 'false'], {
      env: {},
      onStdout: () => undefined,
      onStderr: () => undefined,
    });
    expect(r.exitCode).toBe(1);
    expect(calls('stdin.write')).toEqual([]);
    expect(calls('stdin.close')).toHaveLength(1);
  });

  it('refuses to start an already-aborted run', async () => {
    const ac = new AbortController();
    ac.abort();
    await expect(
      createModalClient(conn).run('sb-1', ['sh', '-c', 'x'], {
        env: {},
        signal: ac.signal,
        onStdout: () => undefined,
        onStderr: () => undefined,
      }),
    ).rejects.toThrow('aborted');
    expect(calls('exec')).toEqual([]);
  });

  it('writes bytes as (data, path) and reads bytes by path', async () => {
    const c = createModalClient(conn);
    const data = new Uint8Array([1]);
    await c.writeFile('sb-1', '/w/a', data);
    expect(calls('writeBytes')[0]?.args).toEqual([data, '/w/a']);
    expect(await c.readFile('sb-1', '/w/a')).toEqual(new Uint8Array([104, 105]));
  });

  it('snapshots with ttlMs and returns plain data; terminates; deletes images', async () => {
    const c = createModalClient(conn);
    expect(await c.snapshotFilesystem('sb-1', { ttlMs: 5 })).toEqual({ imageId: 'im-snap-1' });
    expect(calls('snapshotFilesystem')[0]?.args).toEqual(['sb-1', { ttlMs: 5 }]);
    await c.terminate('sb-1');
    await c.deleteImage('im-9');
    expect(calls('terminate')).toHaveLength(1);
    expect(calls('images.delete')[0]?.args).toEqual(['im-9']);
  });

  it("lists the App's boxes by tag with their tags; a gone image throws NotFoundError", async () => {
    const c = createModalClient(conn);
    expect(await c.list({ t: '1' })).toEqual([
      { sandboxId: 'sb-a', tags: { k: 'v' } },
      { sandboxId: 'sb-b', tags: { k: 'v' } },
    ]);
    expect(calls('sandboxes.list')[0]?.args).toEqual([{ appId: 'ap-1', tags: { t: '1' } }]);
    await expect(c.imageExists('im-gone')).rejects.toMatchObject({ name: 'NotFoundError' });
    await expect(c.imageExists('im-ok')).resolves.toBeUndefined();
  });
});
