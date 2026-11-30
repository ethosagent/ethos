// Plan sandbox-closeout T6 through the composition root: the checkpoint flag follows the provider's
// capabilities and the operator's `snapshotOnExecEnd`, and `retainHours` becomes `archiveAfterMs`.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DefaultSandboxProviderRegistry } from '@ethosagent/execution-sandbox';
import {
  collectExec,
  createFakeSandboxProvider,
  type FakeSandboxOptions,
  type FakeSandboxProvider,
} from '@ethosagent/execution-sandbox/testing';
import { noopLogger } from '@ethosagent/logger';
import { FsStorage } from '@ethosagent/storage-fs';
import type { SecretsResolver } from '@ethosagent/types';
import { afterEach, describe, expect, it } from 'vitest';
import { composeSandbox } from '../compose-sandbox';

const SECRETS: SecretsResolver = {
  get: async () => null,
  set: async () => {},
  delete: async () => {},
  list: async () => [],
};

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

/** A modal-like fake: filesystem snapshots, an idle backstop that terminates the box. */
async function runOnce(
  extra: { providerCfg?: Record<string, string>; retainHours?: number; name?: string } = {},
  fakeOpts: Partial<FakeSandboxOptions> = {},
) {
  const name = extra.name ?? 'fake';
  const registry = new DefaultSandboxProviderRegistry();
  let fake: FakeSandboxProvider | undefined;
  registry.register(name, () => {
    fake = createFakeSandboxProvider({
      mode: 'filesystem',
      snapshot: true,
      deleteSnapshot: true,
      idleBackstop: 'terminate',
      egress: 'domain',
      ...fakeOpts,
    });
    return fake;
  });
  const dir = mkdtempSync(join(tmpdir(), 'ethos-checkpoint-wiring-'));
  dirs.push(dir);
  const rt = composeSandbox({
    sandbox: {
      for: { engineer: name },
      trustedPlugins: ['acme'],
      ...(extra.providerCfg ? { providers: { [name]: extra.providerCfg } } : {}),
      ...(extra.retainHours !== undefined ? { retainHours: extra.retainHours } : {}),
    },
    registry,
    dataDir: dir,
    storage: new FsStorage(),
    secrets: SECRETS,
    logger: noopLogger,
    startReapers: false,
  });
  try {
    const backend = await rt.backendFor(name);
    await collectExec(backend.exec('echo hi > a.txt', { workspaceKey: 'session:s1', env: {} }));
    await new Promise((r) => setTimeout(r, 100)); // the checkpoint settles after the exec returns
    return fake as FakeSandboxProvider;
  } finally {
    await rt.dispose();
  }
}

const count = (f: FakeSandboxProvider, m: string) => f.calls.filter((c) => c.method === m).length;
const createSpec = (f: FakeSandboxProvider) =>
  f.calls.find((c) => c.method === 'create')?.args[0] as { archiveAfterMs?: number };

describe('checkpoint wiring (plan sandbox-closeout T6)', () => {
  it("a provider that declares snapshotOnExecEnd: 'true' checkpoints each exec", async () => {
    const f = await runOnce({ providerCfg: { snapshotOnExecEnd: 'true' } });
    expect(count(f, 'snapshot')).toBe(1);
  });

  it('modal with the field unset keeps its default-on checkpoints', async () => {
    expect(count(await runOnce({ name: 'modal' }), 'snapshot')).toBe(1);
  });

  it("modal with snapshotOnExecEnd: 'false' takes none", async () => {
    const f = await runOnce({ name: 'modal', providerCfg: { snapshotOnExecEnd: 'false' } });
    expect(count(f, 'snapshot')).toBe(0);
  });

  it('a plugin provider (no snapshotOnExecEnd field) with snapshot plus a terminate backstop takes none', async () => {
    expect(count(await runOnce({ name: 'acme/box' }), 'snapshot')).toBe(0);
  });

  it("snapshotOnExecEnd: 'false' turns the flag off", async () => {
    const f = await runOnce({ providerCfg: { snapshotOnExecEnd: 'false' } });
    expect(count(f, 'snapshot')).toBe(0);
  });

  it("a 'pause' backstop takes no checkpoint", async () => {
    expect(count(await runOnce({}, { idleBackstop: 'pause' }), 'snapshot')).toBe(0);
  });

  it('a provider without snapshot support takes none', async () => {
    expect(count(await runOnce({}, { snapshot: false }), 'snapshot')).toBe(0);
  });

  it('retainHours reaches the create spec as archiveAfterMs; 0 sends none', async () => {
    expect(createSpec(await runOnce({ retainHours: 2 })).archiveAfterMs).toBe(2 * 3_600_000);
    expect('archiveAfterMs' in createSpec(await runOnce({ retainHours: 0 }))).toBe(false);
  });
});
