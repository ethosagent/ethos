import { describe, expect, it, vi } from 'vitest';
import { SandboxLifecycleManager } from '../manager';
import {
  createSeedEngine,
  DEFAULT_SEED_COMMANDS,
  parsePktLines,
  resolveRemoteRef,
  SandboxSeedError,
  seedUrlError,
  seedUrlHash,
} from '../seed';
import { createFakeSandboxProvider, createMemoryLedger, type FakeSandboxOptions } from '../testing';
import { BASE_SPEC, clock } from './manager-helpers';

const URL = 'https://git.example/r.git';
const C1 = 'a'.repeat(40);
const C2 = 'b'.repeat(40);
const TOKEN = 'ghp_seed_token_value_1';

function pkt(line: string): string {
  return (line.length + 4).toString(16).padStart(4, '0') + line;
}

const ADVERT =
  pkt('# service=git-upload-pack\n') +
  '0000' +
  pkt(`${C1} HEAD\0multi_ack side-band-64k\n`) +
  pkt(`${C1} refs/heads/main\n`) +
  pkt(`${'c'.repeat(40)} refs/tags/v1\n`) +
  pkt(`${'d'.repeat(40)} refs/tags/v1^{}\n`) +
  '0000';

describe('resolveRemoteRef (S7 step 1)', () => {
  it('parses pkt-lines', () => {
    expect(parsePktLines(ADVERT)).toContain(`${C1} refs/heads/main`);
  });

  it('a 40-hex ref is itself, with no request', async () => {
    const f = vi.fn();
    expect(await resolveRemoteRef(URL, C2, undefined, f)).toBe(C2);
    expect(f).not.toHaveBeenCalled();
  });

  it('resolves a branch and a peeled tag over smart HTTP, sending the token as Basic auth', async () => {
    const f = vi.fn(
      async (_u: string | URL | Request, _init?: RequestInit) => new Response(ADVERT),
    );
    expect(await resolveRemoteRef(URL, 'main', TOKEN, f)).toBe(C1);
    expect(await resolveRemoteRef(`${URL}/`, 'v1', undefined, f)).toBe('d'.repeat(40));
    expect(f.mock.calls[0]?.[0]).toBe(`${URL}/info/refs?service=git-upload-pack`);
    const headers = f.mock.calls[0]?.[1]?.headers as Record<string, string>;
    expect(headers.Authorization).toBe(
      `Basic ${Buffer.from(`x-access-token:${TOKEN}`).toString('base64')}`,
    );
    expect(await resolveRemoteRef(URL, 'nope', undefined, f)).toBeNull();
  });

  it('ssh and scp URLs are unresolved; a non-2xx is unresolved', async () => {
    const f = vi.fn(async () => new Response('no', { status: 401 }));
    expect(await resolveRemoteRef('ssh://git@host/r.git', 'main', undefined, f)).toBeNull();
    expect(await resolveRemoteRef('git@host:r.git', 'main', undefined, f)).toBeNull();
    expect(await resolveRemoteRef(URL, 'main', undefined, f)).toBeNull();
  });
});

describe('seed URL rules', () => {
  it('refuses userinfo and unknown schemes; accepts https, ssh and scp form', () => {
    expect(seedUrlError('https://u:pw@host/r.git')).toMatch(/credentials/);
    expect(seedUrlError('http://host/r.git')).toMatch(/https/);
    expect(seedUrlError('file:///etc')).toMatch(/https/);
    expect(seedUrlError(URL)).toBeNull();
    expect(seedUrlError('ssh://git@host/r.git')).toBeNull();
    expect(seedUrlError('git@github.com:o/r.git')).toBeNull();
    expect(() => createSeedEngine({ url: 'https://u:pw@h/r', ref: 'main' })).toThrow(
      SandboxSeedError,
    );
  });
});

describe('the clone command (S7)', () => {
  it('is the exact per-exec helper form, quoted words, -- before the URL', () => {
    const cmd = DEFAULT_SEED_COMMANDS.clone({
      url: URL,
      ref: 'main',
      depth: 1,
      dir: '/workspace/repo',
    });
    expect(cmd).toBe(
      [
        'GIT_TERMINAL_PROMPT=0 git -c credential.helper= \\',
        `  -c 'credential.helper=!f() { test "$1" = get && printf "username=x-access-token\\npassword=%s\\n" "$ETHOS_GIT_TOKEN"; }; f' \\`,
        '  clone --depth "1" --branch "main" -- "https://git.example/r.git" "/workspace/repo"',
      ].join('\n'),
    );
    expect(cmd).not.toContain(TOKEN);
  });

  it('quotes a hostile ref as one word', () => {
    const cmd = DEFAULT_SEED_COMMANDS.clone({
      url: URL,
      ref: 'x"; rm -rf / #$(id)',
      depth: 1,
      dir: '/w',
    });
    expect(cmd).toContain('--branch "x\\"; rm -rf / #\\$(id)"');
  });
});

function seeded(fakeOpts: Partial<FakeSandboxOptions> = {}, commit = C1) {
  const c = clock();
  const fake = createFakeSandboxProvider({
    mode: 'filesystem',
    snapshot: true,
    clock: c.fn,
    gitRemotes: { [URL]: { branches: { main: C1 }, files: { 'README.md': 'v1\n' }, token: TOKEN } },
    ...fakeOpts,
  });
  const ledger = createMemoryLedger();
  let current = commit;
  const seed = createSeedEngine({
    url: URL,
    ref: 'main',
    token: async () => TOKEN,
    resolveRemoteRef: async () => current,
    snapshotTtlMs: 3_600_000,
  });
  const manager = new SandboxLifecycleManager({
    provider: fake,
    ledger,
    spec: BASE_SPEC,
    processHolder: 'p',
    clock: c.fn,
    seed,
  });
  const execs = () =>
    fake.calls
      .filter((x) => x.method === 'exec')
      .map((x) => ({
        cmd: String(x.args[1]),
        env: (x.args[2] as { env: Record<string, string> }).env,
      }));
  return { fake, ledger, manager, execs, setCommit: (v: string) => (current = v) };
}

describe('seed engine through the manager (S7 steps 2–3)', () => {
  it('first workspace clones with the token in that exec env only, then captures', async () => {
    const { fake, ledger, manager, execs } = seeded();
    await manager.ensureRunning('goal:g1');
    const clone = execs().find((e) => e.cmd.includes(' clone '));
    expect(clone?.env).toEqual({ ETHOS_GIT_TOKEN: TOKEN });
    expect(execs().filter((e) => e.env.ETHOS_GIT_TOKEN).length).toBe(1);
    const create = fake.calls.find((x) => x.method === 'create');
    expect(JSON.stringify(create?.args)).not.toContain(TOKEN);
    const snapIdx = fake.calls.findIndex((x) => x.method === 'snapshot');
    const cmds = fake.calls.map((x) => String(x.args[1] ?? ''));
    const lastCheck =
      cmds.length - 1 - [...cmds].reverse().findIndex((c) => c.includes('remote get-url'));
    expect(snapIdx).toBeGreaterThan(lastCheck);
    expect(ledger.seedSnapshot('fake', seedUrlHash(URL), C1, 0)).not.toBeNull();
  });

  it('second workspace at the same commit starts fromSnapshot, fetches and checks out, no clone', async () => {
    const { fake, manager, execs } = seeded();
    await manager.ensureRunning('goal:g1');
    const before = execs().length;
    await manager.ensureRunning('goal:g2');
    const creates = fake.calls.filter((x) => x.method === 'create');
    expect((creates[1]?.args[0] as { fromSnapshot?: string } | undefined)?.fromSnapshot).toMatch(
      /^fake-snap-/,
    );
    const later = execs().slice(before);
    expect(later.some((e) => e.cmd.includes(' clone '))).toBe(false);
    expect(
      later.some(
        (e) => e.cmd.includes('fetch --depth') && e.cmd.includes('checkout --detach FETCH_HEAD'),
      ),
    ).toBe(true);
  });

  it('a changed commit clones again', async () => {
    const { manager, execs, setCommit, fake } = seeded();
    await manager.ensureRunning('goal:g1');
    fake.control.setRemoteCommit(URL, 'main', C2, { 'README.md': 'v2\n' });
    setCommit(C2);
    await manager.ensureRunning('goal:g2');
    expect(execs().filter((e) => e.cmd.includes(' clone '))).toHaveLength(2);
  });

  it('a provider without snapshot always clones and never captures', async () => {
    const { fake, manager, execs } = seeded({ snapshot: false });
    await manager.ensureRunning('goal:g1');
    await manager.ensureRunning('goal:g2');
    expect(execs().filter((e) => e.cmd.includes(' clone '))).toHaveLength(2);
    expect(fake.calls.some((x) => x.method === 'snapshot')).toBe(false);
  });

  it('a failed credential check skips the capture and records seed_capture_refused', async () => {
    const c = clock();
    const fake = createFakeSandboxProvider({
      mode: 'filesystem',
      snapshot: true,
      clock: c.fn,
      gitRemotes: { [URL]: { branches: { main: C1 }, files: {}, token: TOKEN } },
    });
    const ledger = createMemoryLedger();
    const seed = createSeedEngine({
      url: URL,
      ref: 'main',
      token: async () => TOKEN,
      resolveRemoteRef: async () => C1,
      commands: {
        clone: ({ dir }) => `git clone -- https://x-access-token:${TOKEN}@git.example/r.git ${dir}`,
      },
    });
    const manager = new SandboxLifecycleManager({
      provider: fake,
      ledger,
      spec: BASE_SPEC,
      processHolder: 'p',
      clock: c.fn,
      seed,
    });
    await manager.ensureRunning('goal:g1');
    expect(fake.calls.some((x) => x.method === 'snapshot')).toBe(false);
    expect(ledger.events('goal:g1').some((e) => e.kind === 'seed_capture_refused')).toBe(true);
  });

  it('a failed clone scrubs the token from the error and removes the unseeded box', async () => {
    const c = clock();
    const fake = createFakeSandboxProvider({ mode: 'filesystem', clock: c.fn, gitRemotes: {} });
    const seed = createSeedEngine({
      url: URL,
      ref: 'main',
      token: async () => TOKEN,
      resolveRemoteRef: async () => C1,
      commands: { clone: () => `cat /missing-${TOKEN}` },
    });
    const ledger = createMemoryLedger();
    const manager = new SandboxLifecycleManager({
      provider: fake,
      ledger,
      spec: BASE_SPEC,
      processHolder: 'p',
      clock: c.fn,
      seed,
    });
    const err = await manager.ensureRunning('goal:g1').catch((e: unknown) => e);
    expect(err).toBeInstanceOf(SandboxSeedError);
    expect(String((err as Error).message)).not.toContain(TOKEN);
    expect(fake.control.boxIds()).toEqual([]);
    expect(ledger.getByKey('goal:g1')?.state).toBe('error');
  });
});

describe('seed snapshot lifetime (S11: kept per snapshotTtlHours)', () => {
  const ctxFor = (expiresAt: number | null, recorded: Array<{ expiresAt: number | null }>) => ({
    prep: { commit: C1, urlHash: 'h', token: undefined },
    provider: 'p',
    capabilities: createFakeSandboxProvider({ mode: 'filesystem', snapshot: true }).capabilities,
    exec: async (cmd: string) => ({
      code: 0,
      stdout: cmd.includes('get-url') ? 'https://git.example/r.git' : '',
      stderr: '',
    }),
    capture: async () => ({ snapshotRef: 'snap-1', expiresAt }),
    record: (row: { expiresAt: number | null }) => recorded.push(row),
    event: () => undefined,
    now: () => 1_000,
  });

  it.each([
    [null, 1_000 + 3_600_000], // a provider whose snapshots never expire (E2B): the ledger forgets it at the TTL
    [500_000, 500_000], // a provider expiry sooner than the TTL wins
    [9e12, 1_000 + 3_600_000],
  ])('provider expiry %s → ledger row expires at %s', async (providerExpiry, want) => {
    const recorded: Array<{ expiresAt: number | null }> = [];
    const engine = createSeedEngine({ url: URL, ref: C1, snapshotTtlMs: 3_600_000 });
    const ctx = ctxFor(providerExpiry, recorded);
    await engine.apply(ctx);
    expect(recorded[0]?.expiresAt).toBe(want);
  });
});
