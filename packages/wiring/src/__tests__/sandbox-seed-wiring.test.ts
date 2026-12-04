// Plan 08 Tasks 1.3, 1.4 and 1.6 through the composition root (`composeSandbox`): the git
// seed config reaches the manager (clone once, then reuse the seed snapshot on a second
// workspace, the token only in one exec's env), `execution.sandbox.workloads` reaches the
// runtime, `session:`/`job:` keys get S10 retention, and `metrics()` reports the ledger's
// numbers. A real `sandboxes.db` in a temp dir; the provider is the in-memory fake.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DefaultSandboxProviderRegistry } from '@ethosagent/execution-sandbox';
import {
  collectExec,
  createFakeSandboxProvider,
  type FakeSandboxProvider,
} from '@ethosagent/execution-sandbox/testing';
import { noopLogger } from '@ethosagent/logger';
import { FsStorage } from '@ethosagent/storage-fs';
import type { Logger, SecretsResolver } from '@ethosagent/types';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  composeSandbox,
  DEV_FAKE_SEED_COMMIT,
  DEV_FAKE_SEED_URL,
  evalCaseEndRelease,
  readSandboxMetrics,
  registerBuiltinSandboxProviders,
} from '../compose-sandbox';
import { hostRefResolver, SEED_REF_CACHE_MS } from '../sandbox-seed-resolver';

const URL = 'https://git.example/acme/app.git';
const COMMIT = 'c'.repeat(40);
const TOKEN = 'ghp_wiring_seed_token_0001';
const TOKEN_REF = ['${', 'secrets:execution/sandbox/git_token', '}'].join('');
const SECRETS: SecretsResolver = {
  get: async (ref) => (ref === 'execution/sandbox/git_token' ? TOKEN : null),
  set: async () => {},
  delete: async () => {},
  list: async () => [],
};

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'ethos-seed-wiring-'));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

function compose(
  sandbox: Parameters<typeof composeSandbox>[0]['sandbox'],
  extra: { clock?: () => number; logger?: Parameters<typeof composeSandbox>[0]['logger'] } = {},
) {
  const registry = new DefaultSandboxProviderRegistry();
  let fake: FakeSandboxProvider | undefined;
  registry.register('fake', () => {
    fake = createFakeSandboxProvider({
      mode: 'filesystem',
      snapshot: true,
      egress: 'domain',
      gitRemotes: {
        [URL]: { branches: { main: COMMIT }, files: { 'README.md': 'hello\n' }, token: TOKEN },
      },
    });
    return fake;
  });
  const rt = composeSandbox({
    sandbox,
    registry,
    dataDir: dir,
    storage: new FsStorage(),
    secrets: SECRETS,
    logger: extra.logger ?? noopLogger,
    startReapers: false,
    ...(extra.clock ? { clock: extra.clock } : {}),
  });
  return { rt, fake: () => fake as FakeSandboxProvider };
}

const seedCfg = {
  for: { engineer: 'fake' },
  seed: { git: { url: URL, ref: COMMIT, tokenSecret: TOKEN_REF } },
};

async function run(
  rt: ReturnType<typeof compose>['rt'],
  key: string,
  cmd: string,
): Promise<string> {
  const backend = await rt.backendFor('fake');
  return (await collectExec(backend.exec(cmd, { workspaceKey: key, env: {} }))).stdout;
}

describe('git seeding through composeSandbox (Task 1.3)', () => {
  it('clones once, then the second workspace starts from the seed snapshot; no token persists', async () => {
    const { rt, fake } = compose(seedCfg);
    try {
      expect(await run(rt, 'goal:g1', 'cat /workspace/repo/README.md')).toBe('hello\n');
      expect(await run(rt, 'goal:g2', 'cat /workspace/repo/README.md')).toBe('hello\n');
      const calls = fake().calls;
      const creates = calls.filter((c) => c.method === 'create');
      expect(creates).toHaveLength(2);
      const from = (i: number) =>
        (creates[i]?.args[0] as { fromSnapshot?: string } | undefined)?.fromSnapshot;
      expect(from(0)).toBeUndefined();
      expect(from(1)).toMatch(/^fake-snap-/);
      const execs = calls.filter((c) => c.method === 'exec').map((c) => String(c.args[1]));
      expect(execs.filter((c) => c.includes(' clone '))).toHaveLength(1);
      // The token: never in a create spec, never in a file, never in .git/config.
      expect(JSON.stringify(creates)).not.toContain(TOKEN);
      expect(await run(rt, 'goal:g2', 'cat /workspace/repo/.git/config')).not.toContain(TOKEN);
      const grep = await (await rt.backendFor('fake')).exec(`grep -rlF -e "${TOKEN}" /workspace`, {
        workspaceKey: 'goal:g2',
        env: {},
      });
      expect((await collectExec(grep)).code).toBe(1);
      const m = await rt.metrics();
      expect(m.find((x) => x.provider === 'fake')?.seedSnapshots).toBe(1);
    } finally {
      await rt.dispose();
    }
  });

  it('a seed token that is not a secrets reference refuses the backend, naming the key', async () => {
    const { rt } = compose({ ...seedCfg, seed: { git: { url: URL, tokenSecret: 'ghp_literal' } } });
    try {
      await expect(rt.backendFor('fake')).rejects.toThrow(
        /execution\.sandbox\.seed\.git\.tokenSecret/,
      );
    } finally {
      await rt.dispose();
    }
  });

  it('an unreachable ref host is unresolved (always clone), never a failed create', async () => {
    const resolve = hostRefResolver({
      fetch: async () => {
        throw new Error('ENOTFOUND');
      },
      logger: noopLogger,
    });
    expect(await resolve(URL, 'main', undefined)).toBeNull();
    expect(await resolve('git@github.com:a/b.git', 'main', undefined)).toBeNull();
    expect(await resolve(URL, COMMIT, undefined)).toBe(COMMIT);
  });
});

describe('host ref resolution cache', () => {
  const advert = (sha: string) =>
    new Response(
      ['001e# service=git-upload-pack\n', '0000', `003f${sha} refs/heads/main\n`, '0000'].join(''),
    );

  it('reuses a (url, ref) answer for 30 s, shares one in flight, then asks again', async () => {
    let calls = 0;
    let now = 0;
    const resolve = hostRefResolver({
      fetch: async () => {
        calls++;
        return advert(COMMIT);
      },
      logger: noopLogger,
      clock: () => now,
    });
    const [a, b] = await Promise.all([
      resolve(URL, 'main', undefined),
      resolve(URL, 'main', undefined),
    ]);
    expect([a, b, calls]).toEqual([COMMIT, COMMIT, 1]);
    now = SEED_REF_CACHE_MS - 1;
    expect(await resolve(URL, 'main', undefined)).toBe(COMMIT);
    expect(calls).toBe(1);
    await resolve(URL, 'dev', undefined);
    expect(calls).toBe(2);
    now = SEED_REF_CACHE_MS;
    await resolve(URL, 'main', undefined);
    expect(calls).toBe(3);
  });
});

describe('workloads and non-goal retention (Task 1.4)', () => {
  it('runtime.workloads follows execution.sandbox.workloads, default all four', () => {
    expect(compose({}).rt.workloads).toEqual(['goals', 'evals', 'jobs', 'chat']);
    expect(compose({ workloads: ['chat'] }).rt.workloads).toEqual(['chat']);
  });

  it('a session exec sets retain_until to retainHours after it; a goal exec does not', async () => {
    const { rt } = compose({ for: { engineer: 'fake' }, retainHours: 2 });
    try {
      const t0 = Date.now();
      await run(rt, 'session:cli:chat', 'echo hi');
      await run(rt, 'goal:g1', 'echo hi');
      const until = (await rt.row('session:cli:chat'))?.retainUntil ?? 0;
      expect(until).toBeGreaterThanOrEqual(t0 + 2 * 3_600_000);
      expect((await rt.row('goal:g1'))?.retainUntil).toBeNull();
    } finally {
      await rt.dispose();
    }
  });

  it('release(key) destroys the key through the manager that owns it (eval case end)', async () => {
    const { rt } = compose({ for: { engineer: 'fake' } });
    try {
      await run(rt, 'eval:r1:t1', 'echo hi');
      expect(await rt.release('eval:r1:t1')).toBe(true);
      expect((await rt.row('eval:r1:t1'))?.state).toBe('destroyed');
      expect(await rt.release('eval:nope')).toBe(true);
    } finally {
      await rt.dispose();
    }
  });

  it('a lab-style eval run (no onCaseEnd) gets retain_until and the orphan reaper destroys it', async () => {
    let now = 1_000_000_000;
    const { rt } = compose({ for: { engineer: 'fake' }, retainHours: 2 }, { clock: () => now });
    try {
      await run(rt, 'eval:lab-run:t1', 'echo hi');
      expect((await rt.row('eval:lab-run:t1'))?.retainUntil).toBe(now + 2 * 3_600_000);
      const reaper = await rt.orphanReaperFor('fake');
      await reaper.sweep();
      expect((await rt.row('eval:lab-run:t1'))?.state).toBe('running');
      now += 2 * 3_600_000 + 1;
      const plan = await reaper.sweep();
      expect(plan.destroyRetained).toEqual(['eval:lab-run:t1']);
      expect((await rt.row('eval:lab-run:t1'))?.state).toBe('destroyed');
    } finally {
      await rt.dispose();
    }
  });

  it('a CLI eval run still destroys the workspace eagerly at case end (evalCaseEndRelease)', async () => {
    const { rt } = compose({ for: { engineer: 'fake' } });
    try {
      await run(rt, 'eval:cli-run:t1', 'echo hi');
      await evalCaseEndRelease(rt, noopLogger)('eval:cli-run:t1');
      expect((await rt.row('eval:cli-run:t1'))?.state).toBe('destroyed');
    } finally {
      await rt.dispose();
    }
  });

  it('evalCaseEndRelease logs a refused or failed release and never throws; no workspace is a no-op', async () => {
    const warned: string[] = [];
    const logger: Logger = {
      debug: () => {},
      info: () => {},
      warn: (msg) => void warned.push(msg),
      error: () => {},
      child: () => logger,
    };
    let calls = 0;
    const refuse = evalCaseEndRelease(
      {
        row: async (key) => (key === 'eval:none' ? null : ({ state: 'running' } as never)),
        release: async () => {
          calls += 1;
          return false;
        },
      },
      logger,
    );
    await expect(refuse('eval:r:t')).resolves.toBeUndefined();
    await expect(refuse('eval:none')).resolves.toBeUndefined();
    expect(calls).toBe(1);
    const fail = evalCaseEndRelease(
      {
        row: async () => ({ state: 'running' }) as never,
        release: async () => {
          throw new Error('provider busy');
        },
      },
      logger,
    );
    await expect(fail('eval:r:t')).resolves.toBeUndefined();
    expect(warned).toHaveLength(2);
  });
});

describe('the dev fake carries a demo seed remote (Wave 1 drill)', () => {
  it('clones the demo repo at its fixed commit with no network', async () => {
    const registry = new DefaultSandboxProviderRegistry();
    registerBuiltinSandboxProviders(registry, {
      devProviders: ['fake'],
      storage: new FsStorage(),
      dataDir: dir,
    });
    const rt = composeSandbox({
      sandbox: {
        for: { engineer: 'fake' },
        seed: { git: { url: DEV_FAKE_SEED_URL, ref: DEV_FAKE_SEED_COMMIT } },
      },
      registry,
      dataDir: dir,
      storage: new FsStorage(),
      secrets: SECRETS,
      logger: noopLogger,
      startReapers: false,
    });
    try {
      expect(await run(rt, 'goal:a', 'ls /workspace/repo')).toContain('README.md');
      await run(rt, 'goal:b', 'ls /workspace/repo');
      const m = await readSandboxMetrics({
        storage: new FsStorage(),
        dataDir: dir,
        providers: ['fake'],
      });
      expect(m).toEqual([
        expect.objectContaining({ provider: 'fake', workspaces: 2, seedSnapshots: 1 }),
      ]);
    } finally {
      await rt.dispose();
    }
  });

  it('readSandboxMetrics with no sandboxes.db creates nothing and reports zeros', async () => {
    const storage = new FsStorage();
    const m = await readSandboxMetrics({ storage, dataDir: dir, providers: ['e2b'] });
    expect(m).toEqual([
      expect.objectContaining({ provider: 'e2b', workspaces: 0, restoreP50Ms: null }),
    ]);
    expect(await storage.exists(join(dir, 'sandboxes.db'))).toBe(false);
  });
});
