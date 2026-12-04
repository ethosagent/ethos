// The real facade over `@vercel/sandbox`, with the SDK module mocked (no network). Pins what
// this adapter controls: every SDK call carries token, teamId and projectId explicitly, so the
// SDK's ambient OIDC fallback (taken only when NONE are given,
// dist/utils/get-credentials.js `getCredentials`) is never what decides where the token goes.
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createVercelClient } from '../client';

const sdk = vi.hoisted(() => {
  const seen: Array<{ method: string; args: unknown[] }> = [];
  const box = (name: string) => ({
    name,
    status: 'running',
    tags: { a: 'b' },
    createdAt: new Date(1_000),
    expiresAt: new Date(5_000),
    currentSnapshotId: 'snap_cur',
    async runCommand(p: Record<string, unknown>) {
      seen.push({ method: 'runCommand', args: [p] });
      return {
        async writeStdin(d: string) {
          seen.push({ method: 'writeStdin', args: [d] });
        },
        async closeStdin() {
          seen.push({ method: 'closeStdin', args: [] });
        },
        async *logs() {
          yield { stream: 'stdout', data: 'out\n' };
          yield { stream: 'stderr', data: 'err\n' };
        },
        async wait() {
          return { exitCode: Array.isArray(p.args) && p.args[1] === 'false' ? 1 : 0 };
        },
      };
    },
    async readFileToBuffer(f: { path: string }) {
      seen.push({ method: 'readFileToBuffer', args: [f] });
      return f.path === '/none' ? null : Buffer.from('hi');
    },
    async writeFiles(...args: unknown[]) {
      seen.push({ method: 'writeFiles', args });
    },
    async stop() {
      seen.push({ method: 'stop', args: [] });
      return { snapshot: { id: 'snap_stop' } };
    },
    async delete(...args: unknown[]) {
      seen.push({ method: 'delete', args });
    },
    async extendTimeout(...args: unknown[]) {
      seen.push({ method: 'extendTimeout', args });
    },
    async update(...args: unknown[]) {
      seen.push({ method: 'update', args });
    },
    async snapshot(...args: unknown[]) {
      seen.push({ method: 'snapshot', args });
      return { snapshotId: 'snap_new', expiresAt: new Date(9_000) };
    },
  });
  const Sandbox = {
    create: async (o: unknown) => {
      seen.push({ method: 'create', args: [o] });
      return box('sbx-1');
    },
    get: async (o: { name: string }) => {
      seen.push({ method: 'get', args: [o] });
      return box(o.name);
    },
    list: async (o: unknown) => {
      seen.push({ method: 'list', args: [o] });
      return {
        async *[Symbol.asyncIterator]() {
          yield { name: 'p1' };
          yield { name: 'p2' };
        },
      };
    },
  };
  return { seen, Sandbox };
});

vi.mock('@vercel/sandbox', () => ({ Sandbox: sdk.Sandbox }));

const CONN = { token: 'tok', teamId: 'team_1', projectId: 'prj_1' };
const CREDS = { token: 'tok', teamId: 'team_1', projectId: 'prj_1' };
const calls = (m: string) => sdk.seen.filter((s) => s.method === m);

beforeEach(() => {
  sdk.seen.length = 0;
});

describe('createVercelClient', () => {
  it('carries all three credentials on create, get, resume and list', async () => {
    const c = createVercelClient(CONN);
    await c.create({
      vcpus: 2,
      timeoutMs: 1000,
      tags: { a: 'b' },
      networkPolicy: 'deny-all',
      snapshotExpirationMs: 5,
    });
    await c.getInfo('sbx-1');
    await c.resume('sbx-1');
    await c.list({ key: 'a', value: 'b' });
    expect(calls('create')[0]?.args[0]).toMatchObject(CREDS);
    for (const g of calls('get')) expect(g.args[0]).toMatchObject(CREDS);
    expect(calls('list')[0]?.args[0]).toMatchObject({ ...CREDS, tags: { a: 'b' } });
  });

  it('create is persistent, sized, tagged and policied; never carries env', async () => {
    const c = createVercelClient(CONN);
    await c.create({
      image: 'my-repo:v1',
      region: 'fra1',
      vcpus: 4,
      timeoutMs: 1000,
      tags: { a: 'b' },
      networkPolicy: 'deny-all',
      snapshotExpirationMs: 7,
    });
    const sent = calls('create')[0]?.args[0] as Record<string, unknown>;
    expect(sent).toMatchObject({
      persistent: true,
      timeout: 1000,
      resources: { vcpus: 4 },
      networkPolicy: 'deny-all',
      tags: { a: 'b' },
      snapshotExpiration: 7,
      region: 'fra1',
      image: 'my-repo:v1',
    });
    expect(Object.keys(sent)).not.toContain('env');
  });

  it('a seed snapshot is the source, with no image', async () => {
    const c = createVercelClient(CONN);
    await c.create({
      snapshotId: 'snap_1',
      image: 'ignored',
      vcpus: 1,
      timeoutMs: 1,
      tags: {},
      networkPolicy: 'deny-all',
      snapshotExpirationMs: 0,
    });
    const sent = calls('create')[0]?.args[0] as Record<string, unknown>;
    expect(sent.source).toEqual({ type: 'snapshot', snapshotId: 'snap_1' });
    expect(sent).not.toHaveProperty('image');
  });

  it('resume asks the SDK to resume', async () => {
    await createVercelClient(CONN).resume('sbx-9');
    expect(calls('get')[0]?.args[0]).toMatchObject({ name: 'sbx-9', resume: true });
  });

  it('run is detached, bash -lc, streams both streams, feeds stdin, and a non-zero exit is a result', async () => {
    const c = createVercelClient(CONN);
    const out: string[] = [];
    const r = await c.run('sbx-1', 'echo hi', {
      env: { A: '1' },
      cwd: '/workspace',
      stdin: 'in',
      timeoutMs: 9,
      sudo: true,
      onStdout: (d) => out.push(`o:${d}`),
      onStderr: (d) => out.push(`e:${d}`),
    });
    expect(r).toEqual({ exitCode: 0 });
    expect(out).toEqual(['o:out\n', 'e:err\n']);
    expect(calls('runCommand')[0]?.args[0]).toMatchObject({
      cmd: 'bash',
      args: ['-lc', 'echo hi'],
      env: { A: '1' },
      cwd: '/workspace',
      detached: true,
      stdin: true,
      sudo: true,
      timeoutMs: 9,
    });
    expect(calls('writeStdin')[0]?.args).toEqual(['in']);
    expect(calls('closeStdin')).toHaveLength(1);
    const failed = await c.run('sbx-1', 'false', {
      env: {},
      onStdout: () => undefined,
      onStderr: () => undefined,
    });
    expect(failed.exitCode).toBe(1);
  });

  it('readFile is null for a missing file; stop reports the snapshot; snapshot reports its expiry', async () => {
    const c = createVercelClient(CONN);
    expect(await c.readFile('sbx-1', '/none')).toBeNull();
    expect([...((await c.readFile('sbx-1', '/f')) ?? [])]).toEqual([104, 105]);
    expect(await c.stop('sbx-1')).toEqual({ snapshotId: 'snap_stop' });
    expect(await c.snapshot('sbx-1', { expirationMs: 0 })).toEqual({
      snapshotId: 'snap_new',
      expiresAt: 9_000,
    });
  });

  it('getInfo is a plain copy of the sandbox and never resumes it', async () => {
    const info = await createVercelClient(CONN).getInfo('sbx-1');
    expect(info).toEqual({
      name: 'sbx-1',
      status: 'running',
      tags: { a: 'b' },
      createdAt: 1_000,
      expiresAt: 5_000,
      currentSnapshotId: 'snap_cur',
    });
    expect(calls('get')[0]?.args[0]).not.toHaveProperty('resume');
  });

  it('delete is true and keeps orphan snapshots (no deleteOrphanSnapshots)', async () => {
    const c = createVercelClient(CONN);
    expect(await c.delete('sbx-1')).toBe(true);
    expect(calls('delete')[0]?.args).toEqual([]);
  });

  it('forgets a sandbox after stop: the next call gets a fresh instance', async () => {
    const c = createVercelClient(CONN);
    await c.readFile('sbx-1', '/f');
    await c.readFile('sbx-1', '/f');
    expect(calls('get')).toHaveLength(1);
    await c.stop('sbx-1');
    await c.readFile('sbx-1', '/f');
    expect(calls('get')).toHaveLength(2);
  });

  it('lists without a tag filter when none is given', async () => {
    const out = await createVercelClient(CONN).list();
    expect(out).toEqual([{ name: 'p1' }, { name: 'p2' }]);
    expect(calls('list')[0]?.args[0]).not.toHaveProperty('tags');
  });

  it('network policy and timeout go to update and extendTimeout', async () => {
    const c = createVercelClient(CONN);
    await c.setNetworkPolicy('sbx-1', 'deny-all');
    await c.extendTimeout('sbx-1', 123);
    expect(calls('update')[0]?.args).toEqual([{ networkPolicy: 'deny-all' }]);
    expect(calls('extendTimeout')[0]?.args).toEqual([123]);
  });
});
