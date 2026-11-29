// The E2B provider over a recording mock client (plan 08 Task 1.1; plan 07
// Tasks 4.2, 4.6). No network: the client is injected.

import { SANDBOX_WORKSPACE_ROOT } from '@ethosagent/execution-sandbox';
import { collectExec } from '@ethosagent/execution-sandbox/testing';
import { findComputeRate } from '@ethosagent/pricing';
import { SandboxProviderError } from '@ethosagent/types';
import { describe, expect, it } from 'vitest';
import { E2B_API_KEY_REF } from '../index';
import { E2B_ALL_TRAFFIC } from '../map';
import { e2bOver, KEY, specOf } from './helpers';

const errOf = async (p: Promise<unknown>): Promise<unknown> =>
  p.then(
    () => null,
    (e: unknown) => e,
  );
const callsOf = (calls: { method: string; args: unknown[] }[], method: string) =>
  calls.filter((c) => c.method === method);

describe('E2B create', () => {
  it('sends template, timeout = backstop, pause-on-timeout, tags as metadata; no envs', async () => {
    const { provider, mock } = e2bOver();
    const h = await provider.create(specOf());
    const [create] = callsOf(mock.calls, 'create');
    expect(create?.args[0]).toEqual({
      template: 'base',
      metadata: { 'ethos.deployment': 'd1', 'ethos.workspace': 'w1' },
      timeoutMs: 600_000,
      cpuCount: 2,
      lifecycle: { onTimeout: 'pause', autoResume: false },
      allowInternetAccess: false,
    });
    expect(JSON.stringify(create?.args)).not.toContain('envs');
    // The only other call is the workspace-root mkdir, which binds nothing.
    expect(
      mock.calls
        .filter((c) => c.method !== 'create')
        .map((c) => (c.args[2] as { envs?: unknown }).envs),
    ).toEqual([{}]);
    expect(h.providerId).toMatch(/^fake-/);
  });

  it('creates the workspace root once, right after create, and never again on restore', async () => {
    const { provider, mock } = e2bOver();
    const h = await provider.create(specOf());
    const runs = callsOf(mock.calls, 'run');
    expect(runs).toHaveLength(1);
    expect(runs[0]?.args[1]).toBe(`mkdir -p ${SANDBOX_WORKSPACE_ROOT}`);
    // Before any other call on the box: it follows the create directly.
    const at = mock.calls.findIndex((c) => c.method === 'create');
    expect(mock.calls[at + 1]?.method).toBe('run');
    await provider.hibernate(h, 'filesystem');
    await provider.restore(h, specOf());
    expect(callsOf(mock.calls, 'run')).toHaveLength(1);
  });

  it('a box whose workspace root cannot be made is killed and the create refused', async () => {
    const { provider, mock } = e2bOver();
    const run = mock.client.run.bind(mock.client);
    mock.client.run = async (id, cmd, o) =>
      cmd.startsWith('mkdir -p') ? { exitCode: 1 } : run(id, cmd, o);
    expect(await errOf(provider.create(specOf()))).toBeInstanceOf(Error);
    expect(callsOf(mock.calls, 'kill')).toHaveLength(1);
  });

  it('maps the egress plan onto the network options', async () => {
    const { provider, mock } = e2bOver();
    await provider.create(
      specOf({ egress: { mode: 'allowHosts', hosts: ['github.com'], honoured: true } }),
    );
    await provider.create(
      specOf({ egress: { mode: 'open', honoured: true, deny: ['169.254.169.254/32'] } }),
    );
    const [a, b] = callsOf(mock.calls, 'create').map((c) => c.args[0]);
    expect(a).toMatchObject({ network: { allowOut: ['github.com'], denyOut: [E2B_ALL_TRAFFIC] } });
    expect(b).toMatchObject({ network: { denyOut: ['169.254.169.254/32'] } });
  });

  it('a region pin without providers.e2b.domain is refused before any call', async () => {
    const { provider, mock } = e2bOver();
    const err = await errOf(provider.create(specOf({ region: 'eu' })));
    expect(err).toBeInstanceOf(SandboxProviderError);
    expect(err).toMatchObject({ code: 'region' });
    expect(mock.calls).toEqual([]);
    expect(mock.connections).toEqual([]);
  });

  it('with a vouched domain the pin is the operator’s and the handle carries it', async () => {
    const { provider, mock } = e2bOver({ config: { domain: 'e2b.eu.example' } });
    const h = await provider.create(specOf({ region: 'eu' }));
    expect(h.region).toBe('eu');
    expect(mock.connections).toEqual([{ apiKey: KEY, domain: 'e2b.eu.example' }]);
  });
});

describe('E2B credentials', () => {
  it('resolves execution/e2b/api_key from the vault and passes it explicitly', async () => {
    const { provider, mock, secrets } = e2bOver();
    await provider.create(specOf());
    expect(secrets.reads).toContain(E2B_API_KEY_REF);
    expect(E2B_API_KEY_REF).toBe('execution/e2b/api_key');
    expect(mock.connections).toEqual([{ apiKey: KEY, domain: 'e2b.app' }]);
  });

  it('isAvailable is a vault presence check: it never builds a client', async () => {
    const yes = e2bOver();
    expect(await yes.provider.isAvailable()).toBe(true);
    expect(yes.mock.connections).toEqual([]);
    const no = e2bOver({ key: null });
    expect(await no.provider.isAvailable()).toBe(false);
    const blank = e2bOver({ key: '' });
    expect(await blank.provider.isAvailable()).toBe(false);
    expect(no.mock.connections).toEqual([]);
  });

  it('a call without a key is refused as auth, and no client is built', async () => {
    const { provider, mock } = e2bOver({ key: null });
    const err = await errOf(provider.create(specOf()));
    expect(err).toMatchObject({ code: 'auth', retryable: false });
    expect(mock.connections).toEqual([]);
  });
});

describe('E2B hibernate and restore', () => {
  it('memory asks for a full snapshot and filesystem for filesystem, both strict', async () => {
    const { provider, mock } = e2bOver();
    const s = specOf();
    const h = await provider.create(s);
    expect(await provider.hibernate(h, 'memory')).toEqual({ handle: h, performed: 'memory' });
    await provider.restore(h, s);
    expect(await provider.hibernate(h, 'filesystem')).toEqual({
      handle: h,
      performed: 'filesystem',
    });
    expect(callsOf(mock.calls, 'pause').map((c) => c.args[1])).toEqual([
      { mode: 'full', strict: true },
      { mode: 'filesystem', strict: true },
    ]);
  });

  it('a 503 refusal is busy and retryable, and the box keeps running', async () => {
    const { provider, mock } = e2bOver();
    const h = await provider.create(specOf());
    mock.faults.pauseBusy = 1;
    const err = await errOf(provider.hibernate(h, 'memory'));
    expect(err).toMatchObject({ code: 'busy', retryable: true });
    expect(await provider.status(h)).toBe('running');
  });

  it('restore connects with the backstop timeout and reports the recorded mode', async () => {
    const { provider, mock } = e2bOver();
    const s = specOf();
    const h = await provider.create(s);
    await provider.hibernate(h, 'memory');
    expect(await provider.restore(h, s)).toEqual({ handle: h, processesPreserved: true });
    await provider.hibernate(h, 'filesystem');
    expect(await provider.restore(h, s)).toEqual({ handle: h, processesPreserved: false });
    expect(callsOf(mock.calls, 'connect')[0]?.args[1]).toEqual({ timeoutMs: 600_000 });
  });

  it('a restore with no recorded mode (another process paused it) claims no processes', async () => {
    const one = e2bOver();
    const s = specOf();
    const h = await one.provider.create(s);
    await one.provider.hibernate(h, 'memory');
    const two = e2bOver({ mock: one.mock });
    expect((await two.provider.restore(h, s)).processesPreserved).toBe(false);
  });

  it('a guest-unresponsive snapshot is resumed by reboot, processes lost', async () => {
    const { provider, mock } = e2bOver();
    const s = specOf();
    const h = await provider.create(s);
    await provider.hibernate(h, 'memory');
    mock.faults.guestUnresponsive = true;
    expect(await provider.restore(h, s)).toEqual({ handle: h, processesPreserved: false });
    expect(callsOf(mock.calls, 'connect').at(-1)?.args[1]).toEqual({
      timeoutMs: 600_000,
      onResume: 'reboot',
    });
  });

  it('restoring a box that is gone is not_found', async () => {
    const { provider, mock } = e2bOver();
    const h = await provider.create(specOf());
    mock.fake.control.vanish(h.providerId);
    expect(await errOf(provider.restore(h, specOf()))).toMatchObject({ code: 'not_found' });
  });
});

describe('E2B exec', () => {
  it('passes env, cwd and timeout for this call only and ends with the exit chunk', async () => {
    const { provider, mock } = e2bOver();
    const h = await provider.create(specOf());
    const r = await collectExec(
      provider.exec(h, 'echo "v=$X"; exit 3', {
        env: { X: '1' },
        cwd: '/workspace',
        timeoutMs: 5000,
      }),
    );
    expect(r).toEqual({ stdout: 'v=1\n', stderr: '', code: 3 });
    expect(callsOf(mock.calls, 'run')[1]?.args[2]).toMatchObject({
      envs: { X: '1' },
      cwd: '/workspace',
      timeoutMs: 5000,
    });
  });

  it('with no cwd the command runs in the workspace root (SANDBOX_WORKSPACE_ROOT)', async () => {
    const { provider, mock } = e2bOver();
    const h = await provider.create(specOf());
    await collectExec(provider.exec(h, 'pwd', { env: {} }));
    expect(SANDBOX_WORKSPACE_ROOT).toBe('/workspace');
    expect(callsOf(mock.calls, 'run')[1]?.args[2]).toMatchObject({ cwd: SANDBOX_WORKSPACE_ROOT });
    await collectExec(provider.exec(h, 'pwd', { env: {}, cwd: '/tmp' }));
    expect(callsOf(mock.calls, 'run')[2]?.args[2]).toMatchObject({ cwd: '/tmp' });
  });

  it('a command on a box that stopped is not_found, thrown not exited', async () => {
    const { provider, mock } = e2bOver();
    const h = await provider.create(specOf());
    mock.fake.control.vanish(h.providerId);
    expect(await errOf(collectExec(provider.exec(h, 'echo', { env: {} })))).toMatchObject({
      code: 'not_found',
    });
  });
});

describe('E2B list, status, touch, destroy, files, snapshot', () => {
  it('list filters by metadata and both states', async () => {
    const { provider, mock } = e2bOver();
    const a = await provider.create(specOf({ tags: { 'ethos.deployment': 'mine' } }));
    await provider.create(specOf({ tags: { 'ethos.deployment': 'other' } }));
    await provider.hibernate(a, 'filesystem');
    const found = await provider.list({ 'ethos.deployment': 'mine' });
    expect(found.map((b) => [b.handle.providerId, b.state])).toEqual([
      [a.providerId, 'hibernated'],
    ]);
    expect(typeof found[0]?.createdAt).toBe('number');
    expect(callsOf(mock.calls, 'list')[0]?.args[0]).toEqual({
      metadata: { 'ethos.deployment': 'mine' },
      state: ['running', 'paused'],
    });
  });

  it('list never returns a box whose metadata does not match, even if the server ignores the query', async () => {
    const { provider, mock } = e2bOver();
    await provider.create(specOf({ tags: { 'ethos.deployment': 'other' } }));
    mock.faults.listIgnoresQuery = true;
    expect(await provider.list({ 'ethos.deployment': 'mine' })).toEqual([]);
  });

  it('an unexpected server shape is refused as unknown (Zod), never cast', async () => {
    const { provider, mock } = e2bOver();
    const h = await provider.create(specOf());
    mock.faults.malformedInfo = true;
    expect(await errOf(provider.status(h))).toMatchObject({ code: 'unknown' });
    expect(await errOf(provider.list({}))).toMatchObject({ code: 'unknown' });
  });

  it('status maps paused to hibernated and not found to gone', async () => {
    const { provider } = e2bOver();
    const h = await provider.create(specOf());
    expect(await provider.status(h)).toBe('running');
    await provider.hibernate(h, 'filesystem');
    expect(await provider.status(h)).toBe('hibernated');
    await provider.destroy(h);
    expect(await provider.status(h)).toBe('gone');
  });

  it('touch pushes the provider timeout out by the backstop', async () => {
    const { provider, mock } = e2bOver();
    const h = await provider.create(specOf());
    await provider.touch?.(h, 123_000);
    expect(callsOf(mock.calls, 'setTimeout')[0]?.args).toEqual([h.providerId, 123_000]);
  });

  it('destroy is idempotent', async () => {
    const { provider } = e2bOver();
    const h = await provider.create(specOf());
    await provider.destroy(h);
    await expect(provider.destroy(h)).resolves.toBeUndefined();
  });

  it('files round-trip; a missing file is not_found', async () => {
    const { provider } = e2bOver();
    const h = await provider.create(specOf());
    await provider.writeFile(h, '/workspace/a.txt', new TextEncoder().encode('hi'));
    expect(new TextDecoder().decode(await provider.readFile(h, '/workspace/a.txt'))).toBe('hi');
    expect(await errOf(provider.readFile(h, '/workspace/none'))).toMatchObject({
      code: 'not_found',
    });
  });

  it('snapshot takes a filesystem-only snapshot, kept until deleted', async () => {
    const { provider, mock } = e2bOver();
    const h = await provider.create(specOf());
    const snap = await provider.snapshot?.(h, 3_600_000);
    expect(snap).toEqual({ snapshotRef: expect.stringMatching(/^fake-snap-/), expiresAt: null });
    expect(callsOf(mock.calls, 'createSnapshot')[0]?.args[1]).toEqual({ mode: 'filesystem' });
  });
});

describe('E2B compute pricing', () => {
  it('has a COMPUTE_PRICING row under its capability name', () => {
    const { provider } = e2bOver();
    expect(findComputeRate(provider.capabilities.provider)?.source).toBe('vendor');
  });
});
