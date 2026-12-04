// Plan 08 Task 0.11 — `composeSandbox` and its seat in `createExecutionRouting`.
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DefaultExecutionBackendRegistry } from '@ethosagent/core';
import { DefaultSandboxProviderRegistry } from '@ethosagent/execution-sandbox';
import {
  collectExec,
  createFakeSandboxProvider,
  createMemoryLedger,
} from '@ethosagent/execution-sandbox/testing';
import { noopLogger } from '@ethosagent/logger';
import { FsStorage, InMemoryStorage } from '@ethosagent/storage-fs';
import type { PersonalityConfig, SandboxProvider, SecretsResolver } from '@ethosagent/types';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { availableWithin, composeSandbox, sandboxCatalog } from '../compose-sandbox';
import { createExecutionRouting } from '../compose-tools';
import { BUILTIN_SANDBOX_PROVIDERS } from '../sandbox-builtins';

const SECRETS: SecretsResolver = {
  get: async (ref) => (ref === 'execution/sandbox/env/TOKEN' ? 'tok-value-123456' : null),
  set: async () => {},
  delete: async () => {},
  list: async () => [],
};
const REF = ['${', 'secrets:execution/sandbox/env/TOKEN', '}'].join('');

const ENGINEER = { id: 'engineer', name: 'engineer', toolset: ['terminal'] } as never;
const CHAT = { id: 'chat', name: 'chat', toolset: [] } as unknown as PersonalityConfig;
const NOT_CONTAINERIZED = { env: {}, fileExists: () => false, readFile: () => null };

function runtime(sandbox: Parameters<typeof composeSandbox>[0]['sandbox'], extra = {}) {
  const registry = new DefaultSandboxProviderRegistry();
  const built: SandboxProvider[] = [];
  registry.register('fake', () => {
    const p = createFakeSandboxProvider({ mode: 'filesystem', egress: 'domain' });
    built.push(p);
    return p;
  });
  registry.register('broken', () => {
    throw new Error('factory exploded');
  });
  const rt = composeSandbox({
    sandbox,
    registry,
    dataDir: '/state',
    storage: new InMemoryStorage(),
    secrets: SECRETS,
    logger: noopLogger,
    ledger: createMemoryLedger(),
    startReapers: false,
    ...extra,
  });
  return { rt, built };
}

async function routing(rt: ReturnType<typeof runtime>['rt'], people: PersonalityConfig[]) {
  return createExecutionRouting({
    personalities: { get: (id) => people.find((p) => p.id === id) },
    activePerson: people[0] as PersonalityConfig,
    registry: new DefaultExecutionBackendRegistry(),
    sandbox: rt,
    secrets: SECRETS,
    logger: noopLogger,
    substitutionVars: { ethosHome: '/state', cwd: '/tmp' },
    disableDocker: true,
    containerized: NOT_CONTAINERIZED,
  });
}

afterEach(() => vi.useRealTimers());

describe('composeSandbox', () => {
  it('builds one backend per provider and caches it', async () => {
    const { rt, built } = runtime({ provider: 'fake' });
    const a = await rt.backendFor('fake');
    const b = await rt.backendFor('fake');
    expect(a).toBe(b);
    expect(built).toHaveLength(1);
  });

  it('resolves env refs per exec and scrubs the value from output', async () => {
    const { rt } = runtime({ provider: 'fake', env: { TOKEN: REF } });
    const backend = await rt.backendFor('fake');
    const out = await collectExec(backend.exec('printenv TOKEN', { workspaceKey: 'goal:g1' }));
    expect(out.stdout).not.toContain('tok-value-123456');
    expect(out.stdout).toContain('‹secret:TOKEN›');
  });

  it('a missing secret ref refuses that exec and names the ref', async () => {
    const missing = ['${', 'secrets:execution/sandbox/env/NOPE', '}'].join('');
    const { rt } = runtime({ provider: 'fake', env: { NOPE: missing } });
    const backend = await rt.backendFor('fake');
    await expect(collectExec(backend.exec('echo', { workspaceKey: 'goal:g1' }))).rejects.toThrow(
      /execution\/sandbox\/env\/NOPE/,
    );
  });

  it('a literal env value refuses the backend build, naming the key', async () => {
    const { rt } = runtime({ provider: 'fake', env: { RAW: 'hunter2' } });
    await expect(rt.backendFor('fake')).rejects.toThrow(/execution\.sandbox\.env\.RAW/);
  });

  it('creates the ledger directory through Storage and opens sandboxes.db there', async () => {
    const root = mkdtempSync(join(tmpdir(), 'ethos-sbx-'));
    const dataDir = join(root, 'nested', 'state');
    const storage = new FsStorage();
    const mkdir = vi.spyOn(storage, 'mkdir');
    const rt = composeSandbox({
      sandbox: undefined,
      registry: new DefaultSandboxProviderRegistry(),
      dataDir,
      storage,
      secrets: SECRETS,
      logger: noopLogger,
      startReapers: false,
    });
    expect(await rt.rows()).toEqual([]);
    expect(mkdir).toHaveBeenCalledWith(dataDir);
    expect(existsSync(join(dataDir, 'sandboxes.db'))).toBe(true);
    await rt.dispose();
    rmSync(root, { recursive: true, force: true });
  });

  it('starts heartbeat and both reapers with the first manager, and stops all three on dispose', async () => {
    const { rt } = runtime({ provider: 'fake' }, { startReapers: true });
    const manager = await rt.managerFor('fake');
    const startHb = vi.spyOn(manager, 'stop');
    const orphan = await rt.orphanReaperFor('fake');
    const stopOrphan = vi.spyOn(orphan, 'stop');
    await rt.dispose();
    expect(startHb).toHaveBeenCalledTimes(1);
    expect(stopOrphan).toHaveBeenCalledTimes(1);
    await expect(rt.managerFor('other')).rejects.toThrow(/disposed/);
  });
});

describe('createExecutionRouting with sandboxes', () => {
  it('routes a for.<id> personality to the sandbox and refuses process_* with D17', async () => {
    const { rt } = runtime({ provider: 'fake', for: { engineer: 'fake' } });
    const r = await routing(rt, [ENGINEER, CHAT]);
    expect(r.posture.backend).toBe('sandbox');
    const exec = await r.exec('engineer');
    expect(exec.backend).toBeDefined();
    expect(exec.hostExecForbidden).toBe(false);
    const proc = await r.process('engineer');
    expect(proc.backend).toBeUndefined();
    expect(proc.hostExecForbidden).toBe(true);
    expect(proc.hostExecForbiddenMessage).toBe(
      'process tools are not routed to a cloud sandbox in v1',
    );
  });

  it('workloads [goals]: a goal key reaches the box; a chat key with no sandboxed normal backend is refused', async () => {
    const { rt } = runtime({ for: { engineer: 'fake' }, workloads: ['goals'] });
    const r = await routing(rt, [ENGINEER]);
    const backend = (await r.exec('engineer')).backend;
    if (!backend) throw new Error('no backend');
    const ok = await collectExec(backend.exec('echo hi', { workspaceKey: 'goal:g1' }));
    expect(ok.stdout).toBe('hi\n');
    await expect(
      collectExec(backend.exec('echo hi', { workspaceKey: 'session:cli:1' })),
    ).rejects.toThrow(/would run on this machine/);
  });

  it('by default (all four workloads) a chat key reaches the box too', async () => {
    const { rt } = runtime({ for: { engineer: 'fake' } });
    const backend = (await (await routing(rt, [ENGINEER])).exec('engineer')).backend;
    if (!backend) throw new Error('no backend');
    const ok = await collectExec(backend.exec('echo hi', { workspaceKey: 'session:cli:1' }));
    expect(ok.stdout).toBe('hi\n');
    expect((await rt.row('session:cli:1'))?.provider).toBe('fake');
  });

  it('a non-default personality whose provider fails to build refuses that turn without crashing', async () => {
    const { rt } = runtime({ for: { engineer: 'broken' } });
    const r = await routing(rt, [CHAT, ENGINEER]);
    const turn = await r.exec('engineer');
    expect(turn.backend).toBeUndefined();
    expect(turn.hostExecForbidden).toBe(true);
    expect(turn.hostExecForbiddenMessage).toMatch(/factory exploded|not registered/);
  });

  it('a refused sandbox posture (unknown provider) is not_available, never the host', async () => {
    const { rt } = runtime({ for: { engineer: 'e2b' } });
    const r = await routing(rt, [ENGINEER]);
    expect(r.posture.sandboxRefused?.reason).toBe('provider-unknown');
    const turn = await r.exec('engineer');
    expect(turn.backend).toBeUndefined();
    expect(turn.hostExecForbidden).toBe(true);
    expect(turn.hostExecForbiddenMessage).toContain("'e2b' is not registered");
  });
});

describe('sandbox catalog', () => {
  it('bounds isAvailable so a hung provider reads as unavailable', async () => {
    vi.useFakeTimers();
    const pending = availableWithin(() => new Promise<boolean>(() => undefined), 2000);
    await vi.advanceTimersByTimeAsync(2000);
    await expect(pending).resolves.toBe(false);
  });

  it('lists the fake only when the dev flag registers it, marked dev', async () => {
    const opts = {
      storage: new InMemoryStorage(),
      dataDir: '/s',
      secrets: SECRETS,
      logger: noopLogger,
    };
    const names = async (dev: string[]) =>
      (await sandboxCatalog({ ...opts, devProviders: dev })()).map((e) => [e.name, e.source]);
    // Every built-in (Waves 1-2, `BUILTIN_SANDBOX_PROVIDERS`) is listed, the not-yet-offered Fly
    // Machines included; the fake appears only under the flag.
    expect(await names([])).toEqual(
      Object.keys(BUILTIN_SANDBOX_PROVIDERS)
        .sort()
        .map((n) => [n, 'builtin']),
    );
    const listed = await sandboxCatalog({ ...opts, devProviders: ['fake'] })();
    const fake = listed.find((e) => e.name === 'fake');
    expect([fake?.source, fake?.available]).toEqual(['dev', true]);
    expect(fake?.capabilities.hibernate).toBe('filesystem');
  });
});

describe('sandbox catalog metrics', () => {
  it('reads metrics from the live runtime when one exists, opening no second ledger', async () => {
    const storage = new InMemoryStorage();
    const asked: Array<readonly string[] | undefined> = [];
    const zero = {
      workspaces: 7,
      restores: 0,
      restoreP50Ms: null,
      restoreP95Ms: null,
      pauseRefusals: 0,
      downgrades: 0,
      seedSnapshots: 0,
    };
    const list = await sandboxCatalog({
      devProviders: [],
      storage: { ...storage, exists: async () => true } as never,
      dataDir: '/s',
      secrets: SECRETS,
      logger: noopLogger,
      runtime: () => ({
        metrics: async (names) => {
          asked.push(names);
          return (names ?? []).map((provider) => ({ provider, ...zero }));
        },
      }),
    })();
    expect(asked).toEqual([Object.keys(BUILTIN_SANDBOX_PROVIDERS).sort()]);
    expect(list.find((e) => e.name === 'e2b')?.metrics.workspaces).toBe(7);
  });
});

describe('sandbox catalog cache', () => {
  it('probes in parallel, dedupes an in-flight call and caches for 5 s', async () => {
    let builds = 0;
    const providers = {
      fake: () => {
        builds++;
        return createFakeSandboxProvider({ mode: 'filesystem' });
      },
    };
    let now = 0;
    const list = sandboxCatalog({
      devProviders: [],
      storage: new InMemoryStorage(),
      dataDir: '/s',
      secrets: SECRETS,
      logger: noopLogger,
      providers,
      clock: () => now,
    });
    const [a, b] = await Promise.all([list(), list()]);
    expect(a).toBe(b);
    expect(builds).toBe(1);
    now = 4_999;
    await list();
    expect(builds).toBe(1);
    now = 5_000;
    await list();
    expect(builds).toBe(2);
  });
});
