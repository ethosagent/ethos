// The Daytona provider over a recording mock client (plan 08 Task 2.2). No network: the client is
// injected.

import { SANDBOX_WORKSPACE_ROOT } from '@ethosagent/execution-sandbox';
import { collectExec } from '@ethosagent/execution-sandbox/testing';
import { SandboxProviderError } from '@ethosagent/types';
import { describe, expect, it } from 'vitest';
import { DAYTONA_API_KEY_REF } from '../index';
import { daytonaOver, KEY, specOf } from './helpers';
import { MockDaytonaError } from './mock-daytona';

const errOf = async (p: Promise<unknown>): Promise<unknown> =>
  p.then(
    () => null,
    (e: unknown) => e,
  );
const callsOf = (calls: { method: string; args: unknown[] }[], method: string) =>
  calls.filter((c) => c.method === method);

describe('Daytona create', () => {
  it('sends snapshot, labels, stop backstop, no auto-delete, block-all; no envs', async () => {
    const { provider, mock } = daytonaOver();
    const h = await provider.create(specOf({ template: 'my-snap' }));
    const [create] = callsOf(mock.calls, 'create');
    expect(create?.args[0]).toEqual({
      snapshot: 'my-snap',
      labels: { 'ethos.deployment': 'd1', 'ethos.workspace': 'w1' },
      autoStopInterval: 10,
      autoDeleteInterval: -1,
      networkBlockAll: true,
    });
    expect(JSON.stringify(create?.args)).not.toMatch(/envVars|secrets|volumes/);
    // The only other call is the workspace-root mkdir, which binds nothing.
    expect(
      mock.calls
        .filter((c) => c.method === 'run')
        .map((c) => (c.args[2] as { envs?: unknown }).envs),
    ).toEqual([{}]);
    expect(h.providerId).toMatch(/^fake-/);
  });

  it('creates the workspace root once, right after create, and never again on restore', async () => {
    const { provider, mock } = daytonaOver();
    const h = await provider.create(specOf());
    const runs = callsOf(mock.calls, 'run');
    expect(runs).toHaveLength(1);
    // One round trip: as the default user, else through passwordless sudo.
    expect(runs[0]?.args[1]).toMatch(
      new RegExp(`^mkdir -p ${SANDBOX_WORKSPACE_ROOT} \\|\\| sudo -n sh -c "mkdir -p`),
    );
    await provider.hibernate(h, 'filesystem');
    await provider.restore(h, specOf());
    expect(callsOf(mock.calls, 'run')).toHaveLength(1);
  });

  it('a box whose workspace root cannot be made is deleted and the create refused', async () => {
    const { provider, mock } = daytonaOver();
    const run = mock.client.run.bind(mock.client);
    const cmds: string[] = [];
    mock.client.run = async (id, cmd, o) => {
      cmds.push(cmd);
      return cmd.includes('mkdir -p') ? { exitCode: 1 } : run(id, cmd, o);
    };
    expect(await errOf(provider.create(specOf()))).toBeInstanceOf(Error);
    expect(callsOf(mock.calls, 'delete')).toHaveLength(1);
    // One command carries the sudo fallback: no second round trip.
    expect(cmds).toHaveLength(1);
    expect(cmds[0]).toContain('|| sudo -n sh -c');
  });

  it('an aborted create deletes the box it made', async () => {
    const { provider, mock } = daytonaOver();
    const ac = new AbortController();
    const create = mock.client.create.bind(mock.client);
    mock.client.create = async (o) => {
      const r = await create(o);
      ac.abort();
      return r;
    };
    expect(await errOf(provider.create(specOf(), ac.signal))).toBeDefined();
    expect(callsOf(mock.calls, 'delete')).toHaveLength(1);
  });

  it('maps the egress plan: an allowlist is an allow list, never open', async () => {
    const { provider, mock } = daytonaOver();
    await provider.create(
      specOf({ egress: { mode: 'allowCidrs', cidrs: ['10.0.0.0/8'], honoured: true } }),
    );
    await provider.create(specOf({ egress: { mode: 'open', honoured: true } }));
    const [a, b] = callsOf(mock.calls, 'create').map((c) => c.args[0]);
    expect(a).toMatchObject({ networkAllowList: '10.0.0.0/8' });
    expect(b).not.toHaveProperty('networkBlockAll');
    expect(String((b as { networkAllowList: string }).networkAllowList)).not.toContain(
      '169.254.0.0/16',
    );
  });

  it('a spec region becomes the SDK target, and the handle carries what the server reports', async () => {
    const { provider, mock } = daytonaOver();
    mock.faults.target = 'eu';
    const h = await provider.create(specOf({ region: 'eu' }));
    expect(callsOf(mock.calls, 'create')[0]?.args[0]).toMatchObject({ target: 'eu' });
    expect(h.region).toBe('eu');
  });

  it('the configured target is the default pin; an unknown region is refused before any call', async () => {
    const withTarget = daytonaOver({ config: { target: 'us' } });
    await withTarget.provider.create(specOf());
    expect(callsOf(withTarget.mock.calls, 'create')[0]?.args[0]).toMatchObject({ target: 'us' });
    const { provider, mock } = daytonaOver();
    const err = await errOf(provider.create(specOf({ region: 'mars' })));
    expect(err).toMatchObject({ code: 'region' });
    expect(mock.calls).toEqual([]);
  });

  it('a seed snapshot is created from by its name', async () => {
    const { provider, mock } = daytonaOver();
    const h = await provider.create(specOf());
    const snap = await provider.snapshot?.(h, null);
    await provider.create(specOf({ fromSnapshot: snap?.snapshotRef ?? '' }));
    expect(callsOf(mock.calls, 'create')[1]?.args[0]).toMatchObject({
      snapshot: snap?.snapshotRef,
    });
  });

  it('memory opt-in sends autoPauseInterval with auto-stop disabled', async () => {
    const { provider, mock } = daytonaOver({ config: { hibernate: 'memory' } });
    await provider.create(specOf());
    expect(callsOf(mock.calls, 'create')[0]?.args[0]).toMatchObject({
      autoPauseInterval: 10,
      autoStopInterval: 0,
    });
  });

  it('refuses a hibernate setting that is neither filesystem nor memory', () => {
    expect(() => daytonaOver({ config: { hibernate: 'archive' } })).toThrow(SandboxProviderError);
  });
});

describe('Daytona credentials', () => {
  it('resolves execution/daytona/api_key from the vault and passes it explicitly', async () => {
    const { provider, mock, secrets } = daytonaOver();
    await provider.create(specOf());
    expect(secrets.reads).toContain(DAYTONA_API_KEY_REF);
    expect(DAYTONA_API_KEY_REF).toBe('execution/daytona/api_key');
    expect(mock.connections).toEqual([{ apiKey: KEY }]);
  });

  it('isAvailable is a vault presence check: it never builds a client', async () => {
    const yes = daytonaOver();
    expect(await yes.provider.isAvailable()).toBe(true);
    expect(yes.mock.connections).toEqual([]);
    const no = daytonaOver({ key: null });
    expect(await no.provider.isAvailable()).toBe(false);
    const blank = daytonaOver({ key: '' });
    expect(await blank.provider.isAvailable()).toBe(false);
    expect(no.mock.connections).toEqual([]);
  });

  it('a call without a key is refused as auth, and no client is built', async () => {
    const { provider, mock } = daytonaOver({ key: null });
    const err = await errOf(provider.create(specOf()));
    expect(err).toMatchObject({ code: 'auth', retryable: false });
    expect(mock.connections).toEqual([]);
  });
});

describe('Daytona hibernate and restore', () => {
  it('filesystem mode stops the box, even when memory is asked for', async () => {
    const { provider, mock } = daytonaOver();
    const s = specOf();
    const h = await provider.create(s);
    expect(await provider.hibernate(h, 'memory')).toEqual({ handle: h, performed: 'filesystem' });
    expect(callsOf(mock.calls, 'stop')).toHaveLength(1);
    expect(callsOf(mock.calls, 'pause')).toHaveLength(0);
    expect(await provider.restore(h, s)).toEqual({ handle: h, processesPreserved: false });
    expect(callsOf(mock.calls, 'start')).toHaveLength(1);
  });

  it('memory opt-in on a linux-vm pauses and a restore reports the processes kept', async () => {
    const { provider, mock } = daytonaOver({ config: { hibernate: 'memory' } });
    const s = specOf();
    const h = await provider.create(s);
    expect(await provider.hibernate(h, 'memory')).toEqual({ handle: h, performed: 'memory' });
    expect(callsOf(mock.calls, 'pause')).toHaveLength(1);
    expect(await provider.status(h)).toBe('hibernated');
    expect(await provider.restore(h, s)).toEqual({ handle: h, processesPreserved: true });
    // A filesystem hibernate on the same box stops it: no processes claimed.
    await provider.hibernate(h, 'filesystem');
    expect(await provider.restore(h, s)).toEqual({ handle: h, processesPreserved: false });
  });

  it('memory opt-in on a container downgrades to stop and says so', async () => {
    const { provider, mock } = daytonaOver({ config: { hibernate: 'memory' } });
    mock.faults.container = true;
    const h = await provider.create(specOf());
    expect(await provider.hibernate(h, 'memory')).toEqual({ handle: h, performed: 'filesystem' });
    expect(callsOf(mock.calls, 'pause')).toHaveLength(0);
  });

  it('hibernating a parked box again reports how it was parked, without another call', async () => {
    const { provider, mock } = daytonaOver({ config: { hibernate: 'memory' } });
    const h = await provider.create(specOf());
    await provider.hibernate(h, 'memory');
    expect(await provider.hibernate(h, 'memory')).toEqual({ handle: h, performed: 'memory' });
    expect(callsOf(mock.calls, 'pause')).toHaveLength(1);
  });

  it('restoring a running box starts nothing; restoring a gone box is not_found', async () => {
    const { provider, mock } = daytonaOver();
    const h = await provider.create(specOf());
    expect(await provider.restore(h, specOf())).toEqual({ handle: h, processesPreserved: false });
    expect(callsOf(mock.calls, 'start')).toHaveLength(0);
    mock.fake.control.vanish(h.providerId);
    expect(await errOf(provider.restore(h, specOf()))).toMatchObject({ code: 'not_found' });
    expect(await errOf(provider.hibernate(h, 'filesystem'))).toMatchObject({ code: 'not_found' });
  });
});

describe('Daytona exec', () => {
  it('passes env, cwd and timeout (whole seconds) for this call only and ends with the exit chunk', async () => {
    const { provider, mock } = daytonaOver();
    const h = await provider.create(specOf());
    const r = await collectExec(
      provider.exec(h, 'echo "v=$X"; exit 3', {
        env: { X: '1' },
        cwd: '/workspace',
        timeoutMs: 4500,
      }),
    );
    expect(r).toEqual({ stdout: 'v=1\n', stderr: '', code: 3 });
    expect(callsOf(mock.calls, 'run')[1]?.args[2]).toMatchObject({
      envs: { X: '1' },
      cwd: '/workspace',
      timeoutSeconds: 5,
    });
  });

  it('with no cwd the command runs in the workspace root (SANDBOX_WORKSPACE_ROOT)', async () => {
    const { provider, mock } = daytonaOver();
    const h = await provider.create(specOf());
    await collectExec(provider.exec(h, 'pwd', { env: {} }));
    expect(callsOf(mock.calls, 'run')[1]?.args[2]).toMatchObject({ cwd: SANDBOX_WORKSPACE_ROOT });
  });

  it('stdin is refused (the SDK command call takes none), before any provider call', () => {
    const { provider, mock } = daytonaOver();
    expect(() => provider.exec({ providerId: 'x' }, 'cat', { env: {}, stdin: 'hi' })).toThrow(
      SandboxProviderError,
    );
    expect(mock.calls).toEqual([]);
  });

  it('a command on a box that is not started is thrown, not exited', async () => {
    const { provider, mock } = daytonaOver();
    const h = await provider.create(specOf());
    mock.fake.control.vanish(h.providerId);
    expect(await errOf(collectExec(provider.exec(h, 'echo', { env: {} })))).toMatchObject({
      code: expect.stringMatching(/busy|not_found/),
    });
  });
});

describe('Daytona list, status, touch, destroy, files, snapshot', () => {
  it('list filters by label and reports both states', async () => {
    const { provider, mock } = daytonaOver();
    const a = await provider.create(specOf({ tags: { 'ethos.deployment': 'mine' } }));
    await provider.create(specOf({ tags: { 'ethos.deployment': 'other' } }));
    await provider.hibernate(a, 'filesystem');
    const found = await provider.list({ 'ethos.deployment': 'mine' });
    expect(found.map((b) => [b.handle.providerId, b.state])).toEqual([
      [a.providerId, 'hibernated'],
    ]);
    expect(typeof found[0]?.createdAt).toBe('number');
    expect(callsOf(mock.calls, 'list')[0]?.args[0]).toEqual({ 'ethos.deployment': 'mine' });
  });

  it('list never returns a box whose labels do not match, even if the server ignores the query', async () => {
    const { provider, mock } = daytonaOver();
    await provider.create(specOf({ tags: { 'ethos.deployment': 'other' } }));
    mock.faults.listIgnoresQuery = true;
    expect(await provider.list({ 'ethos.deployment': 'mine' })).toEqual([]);
  });

  it('an unexpected server shape is refused as unknown (Zod), never cast', async () => {
    const { provider, mock } = daytonaOver();
    const h = await provider.create(specOf());
    mock.faults.malformedInfo = true;
    expect(await errOf(provider.status(h))).toMatchObject({ code: 'unknown' });
    expect(await errOf(provider.list({}))).toMatchObject({ code: 'unknown' });
    expect(await errOf(provider.hibernate(h, 'filesystem'))).toMatchObject({ code: 'unknown' });
  });

  it('status maps stopped to hibernated and not found to gone', async () => {
    const { provider } = daytonaOver();
    const h = await provider.create(specOf());
    expect(await provider.status(h)).toBe('running');
    await provider.hibernate(h, 'filesystem');
    expect(await provider.status(h)).toBe('hibernated');
    await provider.destroy(h);
    expect(await provider.status(h)).toBe('gone');
  });

  it('a box in an error state is unavailable, not gone', async () => {
    const { provider, mock } = daytonaOver();
    const h = await provider.create(specOf());
    mock.client.get = async (id) => ({ id, state: 'error' });
    expect(await errOf(provider.status(h))).toMatchObject({ code: 'unavailable' });
  });

  it('touch resets the idle timer (throttled), and re-sends the interval only when the backstop moved', async () => {
    const { provider, mock } = daytonaOver();
    const h = await provider.create(specOf({ backstopIdleMs: 600_000 }));
    await provider.touch?.(h, 600_000);
    expect(callsOf(mock.calls, 'setAutoInterval')).toHaveLength(0);
    expect(callsOf(mock.calls, 'refreshActivity')).toHaveLength(1);
    await provider.touch?.(h, 1_800_000);
    expect(callsOf(mock.calls, 'setAutoInterval')[0]?.args).toEqual([h.providerId, 'stop', 30]);
    await provider.touch?.(h, 1_800_000);
    expect(callsOf(mock.calls, 'setAutoInterval')).toHaveLength(1);
    // Throttled: one refresh per DAYTONA_REFRESH_EVERY_MS (`__tests__/index.test.ts`).
    expect(callsOf(mock.calls, 'refreshActivity')).toHaveLength(1);
  });

  it('touch sets the pause interval when memory is opted in', async () => {
    const { provider, mock } = daytonaOver({ config: { hibernate: 'memory' } });
    const h = await provider.create(specOf());
    await provider.touch?.(h, 120_000);
    expect(callsOf(mock.calls, 'setAutoInterval')[0]?.args).toEqual([h.providerId, 'pause', 2]);
  });

  it('destroy is idempotent', async () => {
    const { provider } = daytonaOver();
    const h = await provider.create(specOf());
    await provider.destroy(h);
    await expect(provider.destroy(h)).resolves.toBeUndefined();
  });

  it('destroy surfaces a failure that is not "gone"', async () => {
    const { provider, mock } = daytonaOver();
    const h = await provider.create(specOf());
    mock.client.delete = async () => {
      throw new MockDaytonaError('DaytonaForbiddenError', 'no delete scope', 403);
    };
    expect(await errOf(provider.destroy(h))).toMatchObject({ code: 'auth' });
  });

  it('files round-trip; a missing file is not_found', async () => {
    const { provider } = daytonaOver();
    const h = await provider.create(specOf());
    await provider.writeFile(h, '/workspace/a.txt', new TextEncoder().encode('hi'));
    expect(new TextDecoder().decode(await provider.readFile(h, '/workspace/a.txt'))).toBe('hi');
    expect(await errOf(provider.readFile(h, '/workspace/none'))).toMatchObject({
      code: 'not_found',
    });
  });

  it('snapshot captures the filesystem under an ethos-seed name, kept until deleted', async () => {
    const { provider, mock } = daytonaOver();
    const h = await provider.create(specOf());
    const snap = await provider.snapshot?.(h, 3_600_000);
    expect(snap).toEqual({
      snapshotRef: expect.stringMatching(/^ethos-seed-[0-9a-f]{16}$/),
      expiresAt: null,
    });
    expect(callsOf(mock.calls, 'createSnapshot')[0]?.args).toEqual([
      h.providerId,
      snap?.snapshotRef,
    ]);
  });
});
