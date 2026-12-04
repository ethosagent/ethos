import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { InMemoryStorage } from '@ethosagent/storage-fs';
import { type SandboxHandle, SandboxProviderError, type SandboxSpec } from '@ethosagent/types';
import { describe, expect, it } from 'vitest';
import { collectExec, createFakeSandboxProvider, type FakeSandboxProvider } from '../testing';

const spec = (over: Partial<SandboxSpec> = {}): SandboxSpec => ({
  workspaceKey: 'goal:g1',
  template: 'base',
  cpu: 2,
  memoryMb: 4096,
  egress: { mode: 'block', honoured: true },
  tags: { 'ethos.deployment': 'd1', 'ethos.workspace': 'w1' },
  backstopIdleMs: 600_000,
  ...over,
});

async function boot(opts: Parameters<typeof createFakeSandboxProvider>[0] = { mode: 'memory' }) {
  const fake = createFakeSandboxProvider(opts);
  const h = await fake.create(spec());
  const run = (cmd: string, env: Record<string, string> = {}, stdin?: string) =>
    collectExec(fake.exec(h, cmd, { env, ...(stdin !== undefined ? { stdin } : {}) }));
  return { fake, h, run };
}

describe('fake provider — interpreter', () => {
  it('echo, printf, pwd, exit codes and &&', async () => {
    const { run } = await boot();
    expect(await run('echo hello world')).toEqual({ stdout: 'hello world\n', stderr: '', code: 0 });
    expect((await run("printf '%s-%s\\n' a b")).stdout).toBe('a-b\n');
    expect((await run('pwd')).stdout).toBe('/workspace\n');
    expect((await run('exit 3')).code).toBe(3);
    expect((await run('exit 1 && echo no')).stdout).toBe('');
    expect((await run('echo a && echo b')).stdout).toBe('a\nb\n');
    expect((await run('nosuchcmd')).code).toBe(127);
  });

  it('files: > and >>, cat, ls, mkdir -p, rm', async () => {
    const { run } = await boot();
    await run('mkdir -p d/e && echo one > d/e/f.txt && echo two >> d/e/f.txt');
    expect((await run('cat d/e/f.txt')).stdout).toBe('one\ntwo\n');
    expect((await run('ls d')).stdout).toBe('e\n');
    expect((await run('ls /workspace/d/e')).stdout).toBe('f.txt\n');
    await run('rm -rf d');
    expect((await run('cat d/e/f.txt')).code).toBe(1);
    expect((await run('cat', {}, 'from stdin')).stdout).toBe('from stdin');
  });

  it('env, printenv and $VAR expansion see only this exec env', async () => {
    const { run } = await boot();
    expect((await run('printenv FOO', { FOO: 'bar' })).stdout).toBe('bar\n');
    expect((await run('echo "x=$FOO"', { FOO: 'bar' })).stdout).toBe('x=bar\n');
    expect((await run('env', { FOO: 'bar' })).stdout).toContain('FOO=bar\n');
    // Per-exec isolation: the next exec does not see it.
    expect((await run('printenv FOO')).code).toBe(1);
    expect((await run('echo "x=$FOO"')).stdout).toBe('x=\n');
    expect((await run('A=1 printenv A')).stdout).toBe('1\n');
  });

  it('grep -rlF finds files holding a literal, exit 1 when none', async () => {
    const { run } = await boot();
    await run('mkdir -p a && echo needle-here > a/x && echo nothing > a/y');
    expect(await run('grep -rlF -e needle /workspace')).toMatchObject({
      stdout: '/workspace/a/x\n',
      code: 0,
    });
    expect((await run('grep -rlF -e "$P" /workspace', { P: 'absent' })).code).toBe(1);
  });

  it('sleep N & starts a process; ps lists it; kill stops it', async () => {
    const { run } = await boot();
    await run('sleep 9999 &');
    const ps = (await run('ps')).stdout;
    expect(ps).toMatch(/sleep 9999/);
    const pid = /^(\d+)/m.exec(ps.split('\n').slice(1).join('\n'))?.[1];
    expect(pid).toBeDefined();
    await run(`kill ${pid}`);
    expect((await run('ps')).stdout).not.toMatch(/sleep 9999/);
  });

  it('refuses stdin when created with stdin: false', async () => {
    const fake = createFakeSandboxProvider({ mode: 'memory', stdin: false });
    const h = await fake.create(spec());
    await expect(collectExec(fake.exec(h, 'cat', { env: {}, stdin: 'x' }))).rejects.toMatchObject({
      code: 'unsupported',
    });
  });
});

describe('fake provider — hibernate modes', () => {
  it("mode 'memory' keeps a background process across a memory hibernate", async () => {
    const { fake, h, run } = await boot({ mode: 'memory' });
    await run('sleep 9999 & ');
    const hib = await fake.hibernate(h, 'memory');
    expect(hib.performed).toBe('memory');
    expect(await fake.status(hib.handle)).toBe('hibernated');
    const res = await fake.restore(hib.handle, spec());
    expect(res.processesPreserved).toBe(true);
    expect(res.handle.providerId).toBe(h.providerId);
    const out = await collectExec(fake.exec(res.handle, 'ps', { env: {} }));
    expect(out.stdout).toMatch(/sleep 9999/);
  });

  it("mode 'filesystem' drops processes, keeps files, reports performed: filesystem", async () => {
    const { fake, h, run } = await boot({ mode: 'filesystem' });
    await run('echo kept > a.txt && sleep 9999 &');
    const hib = await fake.hibernate(h, 'memory');
    expect(hib.performed).toBe('filesystem');
    const res = await fake.restore(hib.handle, spec());
    expect(res.processesPreserved).toBe(false);
    const ps = await collectExec(fake.exec(res.handle, 'ps', { env: {} }));
    expect(ps.stdout).not.toMatch(/sleep/);
    const cat = await collectExec(fake.exec(res.handle, 'cat a.txt', { env: {} }));
    expect(cat.stdout).toBe('kept\n');
  });

  it("mode 'none' cannot hibernate", async () => {
    const { fake, h } = await boot({ mode: 'none' });
    await expect(fake.hibernate(h, 'filesystem')).rejects.toMatchObject({ code: 'unsupported' });
    expect(fake.capabilities.hibernate).toBe('none');
  });

  it("resumeIdentity: 'new' changes the providerId on restore", async () => {
    const { fake, h } = await boot({ mode: 'filesystem', resumeIdentity: 'new' });
    const hib = await fake.hibernate(h, 'filesystem');
    const res = await fake.restore(hib.handle, spec());
    expect(res.handle.providerId).not.toBe(h.providerId);
    expect(await fake.status(h)).toBe('gone');
    expect(await fake.status(res.handle)).toBe('running');
  });
});

describe('fake provider — faults', () => {
  it('hibernateBusy refuses N pauses with a retryable busy error', async () => {
    const { fake, h } = await boot({ mode: 'memory', faults: { hibernateBusy: 1 } });
    const err = await fake.hibernate(h, 'memory').catch((e: unknown) => e);
    expect(err).toBeInstanceOf(SandboxProviderError);
    expect(err).toMatchObject({ code: 'busy', retryable: true });
    expect(await fake.status(h)).toBe('running');
    expect((await fake.hibernate(h, 'memory')).performed).toBe('memory');
  });

  it('a vanished box is gone: status, restore and exec say not_found', async () => {
    const { fake, h } = await boot();
    const hib = await fake.hibernate(h, 'memory');
    fake.control.vanish(h.providerId);
    expect(await fake.status(hib.handle)).toBe('gone');
    await expect(fake.restore(hib.handle, spec())).rejects.toMatchObject({ code: 'not_found' });
    await expect(collectExec(fake.exec(h, 'echo', { env: {} }))).rejects.toMatchObject({
      code: 'not_found',
    });
    await expect(fake.destroy(h)).resolves.toBeUndefined();
  });

  it('snapshotExpired makes a restore fail with snapshot_expired', async () => {
    const { fake, h } = await boot({ mode: 'filesystem', faults: { snapshotExpired: true } });
    const hib = await fake.hibernate(h, 'filesystem');
    await expect(fake.restore(hib.handle, spec())).rejects.toMatchObject({
      code: 'snapshot_expired',
    });
  });

  it('slowSnapshotMs delays a snapshot capture', async () => {
    const { fake, h } = await boot({
      mode: 'filesystem',
      snapshot: true,
      faults: { slowSnapshotMs: 30 },
    });
    const t0 = Date.now();
    const snap = await fake.snapshot?.(h, null);
    expect(Date.now() - t0).toBeGreaterThanOrEqual(25);
    expect(snap?.snapshotRef).toMatch(/^fake-snap-/);
  });
});

describe('fake provider — lifecycle bookkeeping', () => {
  it('records create specs, lists by tag, destroy is idempotent', async () => {
    const fake = createFakeSandboxProvider({ mode: 'memory' });
    const a = await fake.create(spec());
    await fake.create(spec({ tags: { 'ethos.deployment': 'd2' } }));
    expect(fake.calls.filter((c) => c.method === 'create')).toHaveLength(2);
    const own = await fake.list({ 'ethos.deployment': 'd1' });
    expect(own.map((b) => b.handle.providerId)).toEqual([a.providerId]);
    expect(own[0]?.tags['ethos.workspace']).toBe('w1');
    await fake.destroy(a);
    await fake.destroy(a);
    expect(await fake.status(a)).toBe('gone');
  });

  it('snapshot + fromSnapshot starts a new box with the captured files', async () => {
    const { fake, h, run } = await boot({ mode: 'filesystem', snapshot: true });
    await run('echo seeded > s.txt');
    const snap = await fake.snapshot?.(h, 60_000);
    expect(snap?.expiresAt).not.toBeNull();
    const b = await fake.create(spec({ fromSnapshot: snap?.snapshotRef }));
    const out = await collectExec(fake.exec(b, 'cat s.txt', { env: {} }));
    expect(out.stdout).toBe('seeded\n');
  });

  it('readFile and writeFile', async () => {
    const { fake, h } = await boot();
    await fake.writeFile(h, '/workspace/b.bin', new Uint8Array([1, 2, 3]));
    expect([...(await fake.readFile(h, '/workspace/b.bin'))]).toEqual([1, 2, 3]);
    await expect(fake.readFile(h, '/workspace/nope')).rejects.toMatchObject({ code: 'not_found' });
  });
});

describe('fake provider — simulated git', () => {
  const remotes = {
    'https://git.example/r.git': {
      commit: 'a'.repeat(40),
      branches: { main: 'a'.repeat(40) },
      files: { 'README.md': 'hello\n' },
      token: 'ghp_secret_token_1',
    },
  };

  it('a clone with the token in the URL writes the userinfo into .git/config', async () => {
    const { run } = await boot({ mode: 'filesystem', gitRemotes: remotes });
    const r = await run(
      'git clone --depth 1 --branch main -- https://x-access-token:ghp_secret_token_1@git.example/r.git /workspace/repo',
    );
    expect(r.code).toBe(0);
    expect((await run('cat /workspace/repo/.git/config')).stdout).toContain(
      'url = https://x-access-token:ghp_secret_token_1@git.example/r.git',
    );
    expect((await run('cat /workspace/repo/README.md')).stdout).toBe('hello\n');
    expect((await run('git -C /workspace/repo remote get-url origin')).stdout).toContain(
      'ghp_secret_token_1@',
    );
  });

  it('a clone through a -c credential helper reading the env keeps no credential', async () => {
    const { run } = await boot({ mode: 'filesystem', gitRemotes: remotes });
    const cmd = [
      'GIT_TERMINAL_PROMPT=0 git -c credential.helper= \\',
      `  -c 'credential.helper=!f() { test "$1" = get && printf "username=x-access-token\\npassword=%s\\n" "$ETHOS_GIT_TOKEN"; }; f' \\`,
      '  clone --depth "1" --branch "main" -- "https://git.example/r.git" "/workspace/repo"',
    ].join('\n');
    expect((await run(cmd, { ETHOS_GIT_TOKEN: 'ghp_secret_token_1' })).code).toBe(0);
    expect((await run('grep -rlF -e "$P" /workspace', { P: 'ghp_secret_token_1' })).code).toBe(1);
    const creds = await run("git -C /workspace/repo config --get-regexp 'credential\\..*'");
    expect(creds.stdout).toBe('');
    expect((await run('git -C /workspace/repo remote get-url origin')).stdout).toBe(
      'https://git.example/r.git\n',
    );
    expect((await run('cat /workspace/repo/.git/shallow')).code).toBe(0);
  });

  it('a clone without the token is refused', async () => {
    const { run } = await boot({ mode: 'filesystem', gitRemotes: remotes });
    const r = await run('git clone -- https://git.example/r.git /workspace/repo');
    expect(r.code).toBe(128);
    expect(r.stderr).toMatch(/Authentication failed/);
  });

  it('fetch + checkout --detach FETCH_HEAD moves HEAD to the new commit', async () => {
    const fake = createFakeSandboxProvider({ mode: 'filesystem', gitRemotes: remotes });
    const h = await fake.create(spec());
    const run = (cmd: string, env: Record<string, string> = {}) =>
      collectExec(fake.exec(h, cmd, { env }));
    await run('git clone -- https://x:ghp_secret_token_1@git.example/r.git /workspace/repo');
    fake.control.setRemoteCommit('https://git.example/r.git', 'main', 'b'.repeat(40), {
      'README.md': 'v2\n',
    });
    const f = await run(
      'git -C /workspace/repo -c credential.helper=!x fetch --depth 1 origin main && git -C /workspace/repo checkout --detach FETCH_HEAD',
      { ETHOS_GIT_TOKEN: 'ghp_secret_token_1' },
    );
    expect(f.code).toBe(0);
    expect((await run('cat /workspace/repo/.git/HEAD')).stdout).toBe(`${'b'.repeat(40)}\n`);
    expect((await run('cat /workspace/repo/README.md')).stdout).toBe('v2\n');
    expect((await run('git ls-remote https://git.example/r.git main')).stdout).toContain(
      'b'.repeat(40),
    );
  });
});

describe('fake provider — persist', () => {
  it('round-trips remote state through an injected Storage', async () => {
    const storage = new InMemoryStorage();
    const persist = { storage, dataDir: '/data' };
    const a: FakeSandboxProvider = createFakeSandboxProvider({ mode: 'filesystem', persist });
    const h: SandboxHandle = await a.create(spec());
    await collectExec(a.exec(h, 'echo durable > d.txt', { env: {} }));
    await a.hibernate(h, 'filesystem');
    expect(await storage.exists('/data/sandbox-fake/state.json')).toBe(true);

    const b = createFakeSandboxProvider({ mode: 'filesystem', persist });
    expect(await b.status(h)).toBe('hibernated');
    const res = await b.restore(h, spec());
    expect(res.handle.providerId).toBe(h.providerId);
    const out = await collectExec(b.exec(res.handle, 'cat d.txt', { env: {} }));
    expect(out.stdout).toBe('durable\n');
  });
});

describe('fake provider never touches the host', () => {
  it('no node:child_process or node:fs import under src/fake/**', () => {
    const dir = join(import.meta.dirname, '..', 'fake');
    const files = readdirSync(dir).filter((f) => statSync(join(dir, f)).isFile());
    expect(files.length).toBeGreaterThan(0);
    for (const f of files) {
      const src = readFileSync(join(dir, f), 'utf-8');
      expect(src, f).not.toMatch(
        /(?:from\s+|import\s*\(\s*|require\s*\(\s*)['"](?:node:)?(?:child_process|fs)(?:\/promises)?['"]/,
      );
      expect(src, f).not.toMatch(/process\.getBuiltinModule/);
    }
  });
});

describe('fake provider — checkpoint support (plan sandbox-closeout T6)', () => {
  const opts = { mode: 'filesystem', snapshot: true, deleteSnapshot: true } as const;

  it('terminateBox removes the box and keeps its snapshots; status is hibernated for a kept ref', async () => {
    const f = createFakeSandboxProvider(opts);
    const h = await f.create(spec());
    const { snapshotRef } = (await f.snapshot?.(h, null)) ?? { snapshotRef: '' };
    f.control.terminateBox(h.providerId);
    expect(f.control.boxIds()).toEqual([]);
    expect(f.control.snapshotRefs()).toEqual([snapshotRef]);
    expect(await f.status({ ...h, snapshotRef })).toBe('hibernated');
    expect(await f.status(h)).toBe('gone');
  });

  it('restore of a terminated box rebuilds it from the named snapshot, files intact', async () => {
    const f = createFakeSandboxProvider(opts);
    const h = await f.create(spec());
    await f.writeFile(h, 'a.txt', new TextEncoder().encode('hi'));
    const { snapshotRef } = (await f.snapshot?.(h, null)) ?? { snapshotRef: '' };
    f.control.terminateBox(h.providerId);
    const res = await f.restore({ ...h, snapshotRef }, spec());
    expect(res.processesPreserved).toBe(false);
    expect(new TextDecoder().decode(await f.readFile(res.handle, 'a.txt'))).toBe('hi');
  });

  it('restore without a kept snapshot is not_found; an expired one is gone too', async () => {
    let now = 0;
    const f = createFakeSandboxProvider({ ...opts, clock: () => now });
    const h = await f.create(spec());
    const { snapshotRef } = (await f.snapshot?.(h, 10)) ?? { snapshotRef: '' };
    f.control.terminateBox(h.providerId);
    await expect(f.restore(h, spec())).rejects.toMatchObject({ code: 'not_found' });
    now = 11;
    expect(await f.status({ ...h, snapshotRef })).toBe('gone');
  });

  it('deleteSnapshot is idempotent and absent unless asked for', async () => {
    const f = createFakeSandboxProvider(opts);
    const h = await f.create(spec());
    const { snapshotRef } = (await f.snapshot?.(h, null)) ?? { snapshotRef: '' };
    await f.deleteSnapshot?.(snapshotRef);
    await f.deleteSnapshot?.(snapshotRef);
    expect(f.control.snapshotRefs()).toEqual([]);
    expect(
      createFakeSandboxProvider({ mode: 'filesystem', snapshot: true }).deleteSnapshot,
    ).toBeUndefined();
  });

  it('reports the configured idleBackstop and snapshotTtlMs', () => {
    const f = createFakeSandboxProvider({ ...opts, idleBackstop: 'terminate', snapshotTtlMs: 5 });
    expect(f.capabilities.idleBackstop).toBe('terminate');
    expect(f.capabilities.snapshotTtlMs).toBe(5);
    expect(createFakeSandboxProvider(opts).capabilities.idleBackstop).toBe('none');
  });
});
