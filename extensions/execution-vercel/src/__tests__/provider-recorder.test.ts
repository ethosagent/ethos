// The provider over a recording mock client: what it sends, how it narrows and maps, and the
// guarantees the README claims. The shared contract kit is `conformance.test.ts`.

import { SANDBOX_WORKSPACE_ROOT } from '@ethosagent/execution-sandbox';
import { collectExec } from '@ethosagent/execution-sandbox/testing';
import { describe, expect, it } from 'vitest';
import { createVercelSandboxProvider, VERCEL_TOKEN_REF } from '../index';
import {
  DEFAULT_CONFIG,
  memorySecrets,
  PROJECT,
  recordingLogger,
  specOf,
  TEAM,
  TOKEN,
  vercelOver,
} from './helpers';
import { createMockVercel } from './mock-vercel';

const methods = (m: { calls: Array<{ method: string }> }) => m.calls.map((c) => c.method);

describe('credentials', () => {
  it('passes token, teamId and projectId explicitly from the vault and config', async () => {
    const { provider, mock, secrets } = vercelOver();
    await provider.create(specOf());
    expect(mock.connections).toEqual([{ token: TOKEN, teamId: TEAM, projectId: PROJECT }]);
    expect(secrets.reads).toEqual([VERCEL_TOKEN_REF]);
  });

  it('isAvailable is a presence check and never dials Vercel', async () => {
    const { provider, mock } = vercelOver();
    expect(await provider.isAvailable()).toBe(true);
    expect(mock.connections).toEqual([]);
    expect(mock.calls).toEqual([]);
  });

  it('is unavailable without the token, the teamId or the projectId (no ambient OIDC)', async () => {
    expect(await vercelOver({ token: null }).provider.isAvailable()).toBe(false);
    expect(await vercelOver({ config: { projectId: PROJECT } }).provider.isAvailable()).toBe(false);
    expect(await vercelOver({ config: { teamId: TEAM } }).provider.isAvailable()).toBe(false);
  });

  it('create without credentials is an auth error before any client is built', async () => {
    const { provider, mock } = vercelOver({ token: null });
    await expect(provider.create(specOf())).rejects.toMatchObject({
      code: 'auth',
      retryable: false,
    });
    expect(mock.connections).toEqual([]);
  });

  it('a token set later is picked up (a missing one is not kept)', async () => {
    const mock = createMockVercel();
    const secrets = memorySecrets();
    const provider = createVercelSandboxProvider(
      { config: DEFAULT_CONFIG, secrets, logger: recordingLogger() },
      { client: mock.factory },
    );
    await expect(provider.create(specOf())).rejects.toMatchObject({ code: 'auth' });
    await secrets.set(VERCEL_TOKEN_REF, TOKEN);
    await expect(provider.create(specOf())).resolves.toBeDefined();
  });
});

describe('plan', () => {
  it('defaults to hobby (45 min) and reads providers.vercel.plan', () => {
    expect(vercelOver().provider.capabilities.maxSessionMs).toBe(2_700_000);
    expect(
      vercelOver({ config: { ...DEFAULT_CONFIG, plan: 'pro' } }).provider.capabilities.maxSessionMs,
    ).toBe(86_400_000);
  });

  it('an unknown plan falls back to the safe cap and says so', () => {
    const logger = recordingLogger();
    const provider = createVercelSandboxProvider(
      {
        config: { ...DEFAULT_CONFIG, plan: 'enterprise' },
        secrets: memorySecrets({ [VERCEL_TOKEN_REF]: TOKEN }),
        logger,
      },
      { client: createMockVercel().factory },
    );
    expect(provider.capabilities.maxSessionMs).toBe(2_700_000);
    expect(logger.lines.some((l) => l.level === 'warn')).toBe(true);
  });

  it('the create deadline never passes the plan max', async () => {
    const { provider, mock } = vercelOver();
    await provider.create(specOf({ backstopIdleMs: 10 * 3_600_000 }));
    expect(mock.calls.find((c) => c.method === 'create')?.args[0]).toMatchObject({
      timeoutMs: 2_700_000,
    });
  });
});

describe('create', () => {
  it('sends the mapped options and no env', async () => {
    const { provider, mock } = vercelOver();
    const h = await provider.create(specOf({ region: 'sfo1' }));
    expect(h).toEqual({ providerId: expect.any(String), region: 'sfo1' });
    const sent = mock.calls.find((c) => c.method === 'create')?.args[0] as Record<string, unknown>;
    expect(sent).toMatchObject({
      region: 'sfo1',
      vcpus: 2,
      networkPolicy: 'deny-all',
      tags: { 'ethos.deployment': 'd1', 'ethos.workspace': 'w1' },
    });
    expect(Object.keys(sent)).not.toContain('env');
  });

  it('creates the workspace root, as root, before returning', async () => {
    const { provider, mock } = vercelOver();
    const h = await provider.create(specOf());
    const run = mock.calls.find((c) => c.method === 'run');
    expect(run?.args[0]).toBe(h.providerId);
    expect(run?.args[1]).toBe(
      `mkdir -p ${SANDBOX_WORKSPACE_ROOT} && chmod 0777 ${SANDBOX_WORKSPACE_ROOT}`,
    );
    expect(run?.args[2]).toMatchObject({ sudo: true, env: {} });
  });

  it('deletes a box whose workspace root could not be made', async () => {
    const mock = createMockVercel();
    const run = mock.client.run.bind(mock.client);
    mock.client.run = async (name, cmd, o) => {
      await run(name, cmd, o);
      return { exitCode: 1 };
    };
    const { provider } = vercelOver({ mock });
    await expect(provider.create(specOf())).rejects.toThrow('exited 1');
    expect(mock.fake.control.boxIds()).toEqual([]);
    expect(methods(mock)).toContain('delete');
  });

  it('refuses a region outside the SDK list before any call', async () => {
    const { provider, mock } = vercelOver();
    await expect(provider.create(specOf({ region: 'eu' }))).rejects.toMatchObject({
      code: 'region',
    });
    expect(mock.calls).toEqual([]);
  });

  it('refuses an egress plan it cannot represent before any call', async () => {
    const { provider, mock } = vercelOver();
    await expect(
      provider.create(specOf({ egress: { mode: 'open', deny: ['x.example'], honoured: true } })),
    ).rejects.toMatchObject({ code: 'unsupported' });
    expect(mock.calls).toEqual([]);
  });

  it('starts from a seed snapshot without an image', async () => {
    const { provider, mock } = vercelOver();
    const seed = await provider.create(specOf());
    const snap = await provider.snapshot?.(seed, 60_000);
    await provider.create(specOf({ fromSnapshot: snap?.snapshotRef, template: 'tpl' }));
    const creates = mock.calls.filter((c) => c.method === 'create').map((c) => c.args[0]);
    expect(creates[1]).toMatchObject({ snapshotId: snap?.snapshotRef });
    expect(creates[1]).not.toHaveProperty('image');
  });

  it('uses providers.vercel.image over the deployment template', async () => {
    const { provider, mock } = vercelOver({ config: { ...DEFAULT_CONFIG, image: 'my-repo:v1' } });
    await provider.create(specOf({ template: 'tpl' }));
    expect(mock.calls.find((c) => c.method === 'create')?.args[0]).toMatchObject({
      image: 'my-repo:v1',
    });
  });
});

describe('exec', () => {
  it('defaults the cwd to the workspace root and passes env per call', async () => {
    const { provider, mock } = vercelOver();
    const h = await provider.create(specOf());
    const out = await collectExec(provider.exec(h, 'echo hi', { env: { A: '1' } }));
    expect(out).toMatchObject({ stdout: 'hi\n', code: 0 });
    const run = mock.calls.filter((c) => c.method === 'run').at(-1);
    expect(run?.args[2]).toMatchObject({ cwd: SANDBOX_WORKSPACE_ROOT, env: { A: '1' } });
  });

  it('passes stdin, timeout and signal through', async () => {
    const { provider, mock } = vercelOver();
    const h = await provider.create(specOf());
    const ctl = new AbortController();
    await collectExec(
      provider.exec(h, 'cat', {
        env: {},
        stdin: 'data',
        timeoutMs: 5000,
        signal: ctl.signal,
        cwd: '/tmp',
      }),
    );
    const run = mock.calls.filter((c) => c.method === 'run').at(-1);
    expect(run?.args[2]).toMatchObject({
      stdin: 'data',
      timeoutMs: 5000,
      cwd: '/tmp',
      signal: ctl.signal,
    });
  });

  it('maps a missing sandbox to not_found after the chunks already pushed', async () => {
    const { provider, mock } = vercelOver();
    const h = await provider.create(specOf());
    mock.fake.control.vanish(h.providerId);
    await expect(collectExec(provider.exec(h, 'echo x', { env: {} }))).rejects.toMatchObject({
      code: 'not_found',
    });
  });
});

describe('hibernate and restore', () => {
  it('hibernate stops the sandbox and reports the snapshot; it only ever performs filesystem', async () => {
    const { provider } = vercelOver();
    const h = await provider.create(specOf());
    const r = await provider.hibernate(h, 'memory');
    expect(r.performed).toBe('filesystem');
    expect(r.handle.providerId).toBe(h.providerId);
    expect(r.handle.snapshotRef).toMatch(/^snap_stop_/);
    expect(await provider.status(h)).toBe('hibernated');
  });

  it('a stop that reports no snapshot is a failure, not a silent loss', async () => {
    const { provider, mock } = vercelOver();
    const h = await provider.create(specOf());
    mock.faults.stopWithoutSnapshot = true;
    await expect(provider.hibernate(h, 'filesystem')).rejects.toMatchObject({
      code: 'unavailable',
      retryable: false,
    });
  });

  it('restore keeps the name, reports no processes and brings the files back', async () => {
    const { provider } = vercelOver();
    const spec = specOf();
    const h = await provider.create(spec);
    await collectExec(provider.exec(h, 'echo kept > f.txt', { env: {} }));
    const hib = await provider.hibernate(h, 'filesystem');
    const res = await provider.restore(hib.handle, spec);
    expect(res.handle.providerId).toBe(h.providerId);
    expect(res.processesPreserved).toBe(false);
    expect((await collectExec(provider.exec(res.handle, 'cat f.txt', { env: {} }))).stdout).toBe(
      'kept\n',
    );
  });

  it('restore re-applies the spec egress to the stopped sandbox BEFORE the new session starts', async () => {
    const { provider, mock } = vercelOver();
    const h = await provider.create(specOf());
    const hib = await provider.hibernate(h, 'filesystem');
    await provider.restore(
      hib.handle,
      specOf({ egress: { mode: 'allowHosts', hosts: ['github.com'], honoured: true } }),
    );
    const order = methods(mock);
    expect(order.lastIndexOf('setNetworkPolicy')).toBeLessThan(order.lastIndexOf('resume'));
    expect(mock.policies.get(h.providerId)).toMatchObject({ allow: ['github.com'] });
  });

  it('restore refuses an egress plan it cannot represent before waking the box', async () => {
    const { provider, mock } = vercelOver();
    const h = await provider.create(specOf());
    const hib = await provider.hibernate(h, 'filesystem');
    await expect(
      provider.restore(
        hib.handle,
        specOf({ egress: { mode: 'open', deny: ['x.example'], honoured: true } }),
      ),
    ).rejects.toMatchObject({ code: 'unsupported' });
    expect(methods(mock)).not.toContain('resume');
    expect(await provider.status(h)).toBe('hibernated');
  });

  it('an expired snapshot is snapshot_expired', async () => {
    const { provider, mock } = vercelOver();
    const spec = specOf();
    const h = await provider.create(spec);
    const hib = await provider.hibernate(h, 'filesystem');
    mock.faults.snapshotExpired = true;
    await expect(provider.restore(hib.handle, spec)).rejects.toMatchObject({
      code: 'snapshot_expired',
    });
  });
});

describe('destroy and status', () => {
  it('destroy is idempotent and status says gone', async () => {
    const { provider } = vercelOver();
    const h = await provider.create(specOf());
    await provider.destroy(h);
    await provider.destroy(h);
    expect(await provider.status(h)).toBe('gone');
  });

  it('destroy keeps orphan snapshots (a seed snapshot may be this box own)', async () => {
    const { provider, mock } = vercelOver();
    const h = await provider.create(specOf());
    await provider.destroy(h);
    expect(mock.calls.find((c) => c.method === 'delete')?.args).toEqual([h.providerId]);
  });

  it('narrows the sandbox info: a malformed one is unknown, never trusted', async () => {
    const { provider, mock } = vercelOver();
    const h = await provider.create(specOf());
    mock.faults.malformedInfo = true;
    await expect(provider.status(h)).rejects.toMatchObject({ code: 'unknown' });
  });
});

describe('list', () => {
  it('filters by one tag server-side and re-filters every tag here', async () => {
    const { provider, mock } = vercelOver();
    const a = await provider.create(specOf());
    await provider.create(specOf({ tags: { 'ethos.deployment': 'd1', 'ethos.workspace': 'w2' } }));
    await provider.create(specOf({ tags: { 'ethos.deployment': 'other' } }));
    const found = await provider.list({ 'ethos.deployment': 'd1', 'ethos.workspace': 'w1' });
    expect(found.map((b) => b.handle.providerId)).toEqual([a.providerId]);
    expect(mock.calls.filter((c) => c.method === 'list').at(-1)?.args[0]).toEqual({
      key: 'ethos.deployment',
      value: 'd1',
    });
  });

  it('never returns another deployment even if the server ignores the filter', async () => {
    const { provider, mock } = vercelOver();
    await provider.create(specOf());
    const foreign = await provider.create(specOf({ tags: { 'ethos.deployment': 'other' } }));
    mock.faults.listIgnoresQuery = true;
    const found = await provider.list({ 'ethos.deployment': 'd1' });
    expect(found.map((b) => b.handle.providerId)).not.toContain(foreign.providerId);
    expect(found).toHaveLength(1);
  });

  it('reports state and creation time', async () => {
    const { provider } = vercelOver();
    const h = await provider.create(specOf());
    await provider.hibernate(h, 'filesystem');
    const [box] = await provider.list({ 'ethos.deployment': 'd1' });
    expect(box).toMatchObject({ state: 'hibernated', createdAt: expect.any(Number) });
  });
});

describe('files', () => {
  it('round-trips bytes and maps a missing file to not_found', async () => {
    const { provider } = vercelOver();
    const h = await provider.create(specOf());
    await provider.writeFile(h, '/workspace/a.bin', new Uint8Array([1, 2, 3]));
    expect([...(await provider.readFile(h, '/workspace/a.bin'))]).toEqual([1, 2, 3]);
    await expect(provider.readFile(h, '/workspace/none')).rejects.toMatchObject({
      code: 'not_found',
    });
  });
});

describe('touch', () => {
  it('tops the deadline up to backstopIdleMs remaining', async () => {
    let t = 1_000_000;
    const { provider, mock } = vercelOver({ now: () => t });
    const h = await provider.create(specOf());
    mock.deadlines.set(h.providerId, t + 600_000);
    t += 500_000;
    await provider.touch?.(h, 600_000);
    expect(mock.calls.find((c) => c.method === 'extendTimeout')?.args).toEqual([
      h.providerId,
      500_000,
    ]);
  });

  it('skips the getInfo round trip while the known deadline is far enough away (E1)', async () => {
    let t = 1_000_000;
    const { provider, mock } = vercelOver({ now: () => t });
    const h = await provider.create(specOf());
    mock.deadlines.set(h.providerId, t + 600_000);
    mock.calls.length = 0;
    await provider.touch?.(h, 600_000);
    await provider.touch?.(h, 300_000);
    expect(methods(mock)).toEqual([]);
    t += 1;
    await provider.touch?.(h, 600_000);
    expect(methods(mock)).toEqual(['getInfo', 'extendTimeout']);
    // The extension moved the known deadline: the next touch is free again.
    await provider.touch?.(h, 600_000);
    expect(methods(mock)).toEqual(['getInfo', 'extendTimeout']);
  });

  it('does nothing when enough time remains, or when the box is stopped (extending would wake it)', async () => {
    const t = 1_000_000;
    const { provider, mock } = vercelOver({ now: () => t });
    const h = await provider.create(specOf());
    mock.deadlines.set(h.providerId, t + 900_000);
    await provider.touch?.(h, 600_000);
    await provider.hibernate(h, 'filesystem');
    await provider.touch?.(h, 600_000);
    expect(methods(mock)).not.toContain('extendTimeout');
    expect(await provider.status(h)).toBe('hibernated');
  });

  it('surfaces a refused extension as a typed error (the manager only logs it)', async () => {
    let t = 1_000_000;
    const { provider, mock } = vercelOver({ now: () => t });
    const h = await provider.create(specOf());
    mock.deadlines.set(h.providerId, t + 600_000);
    t += 600_000;
    mock.faults.extendFails = true;
    await expect(provider.touch?.(h, 600_000)).rejects.toMatchObject({ code: 'unsupported' });
  });
});

describe('snapshot', () => {
  it('captures a snapshot with the ttl, returns its expiry, and the box wakes on the next exec', async () => {
    const t = 5_000_000;
    const { provider, mock } = vercelOver({ now: () => t });
    const h = await provider.create(specOf());
    const snap = await provider.snapshot?.(h, 60_000);
    expect(snap?.snapshotRef).toBeTruthy();
    expect(snap?.expiresAt).toEqual(expect.any(Number));
    expect(mock.calls.find((c) => c.method === 'snapshot')?.args[1]).toEqual({
      expirationMs: 60_000,
    });
    expect(await provider.status(h)).toBe('hibernated');
    expect((await collectExec(provider.exec(h, 'echo up', { env: {} }))).stdout).toBe('up\n');
    expect(await provider.status(h)).toBe('running');
  });

  it('a null ttl means no expiry', async () => {
    const { provider, mock } = vercelOver();
    const h = await provider.create(specOf());
    const snap = await provider.snapshot?.(h, null);
    expect(mock.calls.find((c) => c.method === 'snapshot')?.args[1]).toEqual({ expirationMs: 0 });
    expect(snap?.expiresAt).toBeNull();
  });
});
