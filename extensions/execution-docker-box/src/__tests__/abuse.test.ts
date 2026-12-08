// Hostile input: every case must be refused before any docker process is spawned.
import { describe, expect, it } from 'vitest';
import { drain, NAME, providerWith, specOf } from './helpers';

const H = { providerId: NAME };

describe('handle ids', () => {
  it.each([
    '',
    'ethos-box-short',
    '--all',
    '-f',
    `${NAME} --privileged`,
    `${NAME}\nrm`,
    'some-other-container',
    `ethos-box-${'A'.repeat(32)}`,
    `../${NAME}`,
  ])('refuses providerId %j on every method', async (id) => {
    const { provider, calls } = providerWith();
    const h = { providerId: id };
    const attempts: Array<() => Promise<unknown>> = [
      () => provider.destroy(h),
      () => provider.status(h),
      () => provider.hibernate(h, 'filesystem'),
      () => provider.restore(h, specOf()),
      () => provider.readFile(h, '/x'),
      () => provider.writeFile(h, '/x', new Uint8Array()),
      () => drain(provider.exec(h, 'id', { env: {} })),
    ];
    for (const attempt of attempts) await expect(attempt()).rejects.toThrow(/invalid box id/);
    expect(calls).toEqual([]);
  });
});

describe('tags become labels', () => {
  it.each([
    [{ '--privileged': 'x' }],
    [{ 'a b': 'x' }],
    [{ 'k=v': 'x' }],
    [{ k: 'line\nbreak' }],
    [{ k: 'nul\0' }],
    [{ k: 'x'.repeat(300) }],
    [{ 'ethos.sandbox': 'other' }],
    [{ '': 'x' }],
  ])('refuses tags %j', async (tags) => {
    const { provider, calls } = providerWith();
    await expect(provider.create(specOf({ tags }))).rejects.toThrow(/tag/);
    expect(calls).toEqual([]);
  });

  it('refuses a list filter that could add a docker filter', async () => {
    const { provider, calls } = providerWith();
    await expect(provider.list({ 'ethos.row': 'x,name=other' })).rejects.toThrow(/tag/);
    await expect(provider.list({ 'a=b': 'x' })).rejects.toThrow(/tag/);
    expect(calls).toEqual([]);
  });
});

describe('image and resources', () => {
  it.each(['', '-v /:/host', 'a b', 'img\nx', '--privileged', 'img;rm', '$(id)', 'a'.repeat(300)])(
    'refuses image %j',
    async (template) => {
      const { provider, calls } = providerWith();
      await expect(provider.create(specOf({ template }))).rejects.toThrow(/image/);
      expect(calls).toEqual([]);
    },
  );

  it.each([0, -1, Number.NaN, Number.POSITIVE_INFINITY, 1000])('refuses cpu %s', async (cpu) => {
    const { provider, calls } = providerWith();
    await expect(provider.create(specOf({ cpu }))).rejects.toThrow(/cpu/);
    expect(calls).toEqual([]);
  });

  it.each([0, 16, 1.5, Number.NaN, 99_999_999])('refuses memoryMb %s', async (memoryMb) => {
    const { provider, calls } = providerWith();
    await expect(provider.create(specOf({ memoryMb }))).rejects.toThrow(/memory/);
    expect(calls).toEqual([]);
  });
});

describe('exec and files', () => {
  it.each(['relative', '', '/a\nb', '/a\0b', '-w'])('refuses cwd %j', async (cwd) => {
    const { provider, calls } = providerWith();
    await expect(drain(provider.exec(H, 'id', { env: {}, cwd }))).rejects.toThrow(/cwd/);
    expect(calls.filter((c) => c.args[0] === 'exec')).toEqual([]);
  });

  it.each([
    ['1X', 'v'],
    ['A-B', 'v'],
    ['A=B', 'v'],
    ['', 'v'],
    ['ETHOS_EXEC_ID', 'v'],
    ['OK', 'nul\0'],
  ])('refuses env %j=%j', async (k, v) => {
    const { provider, calls } = providerWith();
    await expect(drain(provider.exec(H, 'id', { env: { [k]: v } }))).rejects.toThrow(/env/);
    expect(calls.filter((c) => c.args[0] === 'exec')).toEqual([]);
  });

  it.each([
    'relative/dir',
    '',
    '/',
    '/a,target=/etc',
    '/a\nb',
    '/a\0b',
    '/a"b',
    '/var/run/docker.sock',
    '/a/../etc',
  ])('refuses a workspace mount source %j before any docker process', async (hostPath) => {
    const { provider, calls } = providerWith(undefined, {
      workspaceMount: async () => ({ hostPath }),
    });
    await expect(provider.create(specOf())).rejects.toThrow(/mount/);
    expect(calls).toEqual([]);
  });

  it('refuses a command with a NUL byte', async () => {
    const { provider, calls } = providerWith();
    await expect(drain(provider.exec(H, 'id\0', { env: {} }))).rejects.toThrow(/command/);
    expect(calls.filter((c) => c.args[0] === 'exec')).toEqual([]);
  });

  it.each(['relative', '', '-rf', '/a\nb', '/a\0b', 'host:/etc'])(
    'refuses file path %j',
    async (path) => {
      const { provider, calls } = providerWith();
      await expect(provider.readFile(H, path)).rejects.toThrow(/path/);
      await expect(provider.writeFile(H, path, new Uint8Array())).rejects.toThrow(/path/);
      expect(calls.filter((c) => c.args[0] === 'exec')).toEqual([]);
    },
  );
});
