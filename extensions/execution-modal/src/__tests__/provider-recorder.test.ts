// The Modal provider over a recording mock client (plan 08 Task 2.1). No network: the client
// is injected.

import { SANDBOX_WORKSPACE_ROOT } from '@ethosagent/execution-sandbox';
import { collectExec } from '@ethosagent/execution-sandbox/testing';
import { SandboxProviderError } from '@ethosagent/types';
import { describe, expect, it } from 'vitest';
import { MODAL_TOKEN_ID_REF, MODAL_TOKEN_SECRET_REF } from '../index';
import { CREATED_TAG, MODAL_MAX_RUN_MS } from '../map';
import {
  modalOver,
  type RecordedLog,
  recordingLogger,
  specOf,
  TOKEN_ID,
  TOKEN_SECRET,
} from './helpers';
import { createMockModal } from './mock-modal';

const errOf = async (p: Promise<unknown>): Promise<unknown> =>
  p.then(
    () => null,
    (e: unknown) => e,
  );
const callsOf = (calls: { method: string; args: unknown[] }[], method: string) =>
  calls.filter((c) => c.method === method);
const DAY = 24 * 3_600_000;

describe('Modal credentials', () => {
  it('reads both tokens from the vault and passes them, the app and the environment explicitly', async () => {
    const { provider, mock, secrets } = modalOver({
      config: { app: 'my-app', environment: 'prod' },
    });
    await provider.create(specOf());
    expect(secrets.reads).toEqual(
      expect.arrayContaining([MODAL_TOKEN_ID_REF, MODAL_TOKEN_SECRET_REF]),
    );
    expect(mock.connections).toEqual([
      { tokenId: TOKEN_ID, tokenSecret: TOKEN_SECRET, appName: 'my-app', environment: 'prod' },
    ]);
  });

  it('defaults the app and sends no environment when unset', async () => {
    const { provider, mock } = modalOver();
    await provider.create(specOf());
    expect(mock.connections[0]).toEqual({
      tokenId: TOKEN_ID,
      tokenSecret: TOKEN_SECRET,
      appName: 'ethos-sandbox',
    });
  });

  it('isAvailable is a vault presence check of BOTH tokens and never dials Modal', async () => {
    const both = modalOver();
    expect(await both.provider.isAvailable()).toBe(true);
    const noSecret = modalOver({ tokens: { [MODAL_TOKEN_ID_REF]: TOKEN_ID } });
    expect(await noSecret.provider.isAvailable()).toBe(false);
    const none = modalOver({ tokens: {} });
    expect(await none.provider.isAvailable()).toBe(false);
    expect(both.mock.calls).toEqual([]);
    expect(both.mock.connections).toEqual([]);
  });

  it('missing tokens refuse every call as a non-retryable auth error, and a pair set later is picked up', async () => {
    const { provider, secrets } = modalOver({ tokens: {} });
    const e = await errOf(provider.create(specOf()));
    expect(e).toBeInstanceOf(SandboxProviderError);
    expect(e).toMatchObject({ code: 'auth', retryable: false });
    await secrets.set(MODAL_TOKEN_ID_REF, TOKEN_ID);
    await secrets.set(MODAL_TOKEN_SECRET_REF, TOKEN_SECRET);
    expect((await provider.create(specOf())).providerId).toMatch(/^fake-/);
  });
});

describe('Modal create', () => {
  it('sends the image, cores, memory, max lifetime, idle timeout, tags and block; no env', async () => {
    const { provider, mock } = modalOver({ now: () => 1234 });
    const h = await provider.create(specOf());
    const [create] = callsOf(mock.calls, 'create');
    expect(create?.args[0]).toEqual({
      image: { registry: 'debian:bookworm-slim', withTools: true },
      cpu: 1,
      memoryMiB: 4096,
      timeoutMs: MODAL_MAX_RUN_MS,
      idleTimeoutMs: 600_000,
      tags: { 'ethos.deployment': 'd1', 'ethos.workspace': 'w1', [CREATED_TAG]: '1234' },
      blockNetwork: true,
    });
    expect(JSON.stringify(create?.args)).not.toMatch(/"env"|secrets/);
    // The only other call is the workspace-root mkdir, which binds nothing.
    expect(callsOf(mock.calls, 'run').map((c) => (c.args[2] as { env?: unknown }).env)).toEqual([
      {},
    ]);
    expect(h.providerId).toMatch(/^fake-/);
  });

  it('creates the workspace root once, right after create, and never again on restore', async () => {
    const { provider, mock } = modalOver();
    const h = await provider.create(specOf());
    const runs = callsOf(mock.calls, 'run');
    expect(runs).toHaveLength(1);
    expect(runs[0]?.args[1]).toEqual(['sh', '-c', `mkdir -p ${SANDBOX_WORKSPACE_ROOT}`]);
    const at = mock.calls.findIndex((c) => c.method === 'create');
    expect(mock.calls[at + 1]?.method).toBe('run');
    const hib = await provider.hibernate(h, 'filesystem');
    await provider.restore(hib.handle, specOf());
    expect(callsOf(mock.calls, 'run')).toHaveLength(1);
  });

  it('a box whose workspace root cannot be made is terminated and the create refused', async () => {
    const { provider, mock } = modalOver();
    const run = mock.client.run.bind(mock.client);
    mock.client.run = async (id, argv, o) =>
      argv[2]?.startsWith('mkdir -p') ? { exitCode: 1 } : run(id, argv, o);
    expect(await errOf(provider.create(specOf()))).toBeInstanceOf(Error);
    expect(callsOf(mock.calls, 'terminate')).toHaveLength(1);
  });

  it('maps an allowlist plan onto the network fields', async () => {
    const { provider, mock } = modalOver();
    await provider.create(
      specOf({ egress: { mode: 'allowHosts', hosts: ['github.com'], honoured: true } }),
    );
    const [c] = callsOf(mock.calls, 'create');
    expect(c?.args[0]).toMatchObject({ outboundDomainAllowlist: ['github.com'] });
    expect(c?.args[0]).not.toHaveProperty('blockNetwork');
  });

  it('an open plan creates with an IPv4 allowlist that leaves out the metadata floor', async () => {
    const { provider, mock } = modalOver();
    await provider.create(
      specOf({ egress: { mode: 'open', honoured: true, deny: ['169.254.0.0/16'] } }),
    );
    const opts = callsOf(mock.calls, 'create')[0]?.args[0] as
      | { outboundCidrAllowlist?: string[]; blockNetwork?: boolean }
      | undefined;
    expect(opts?.blockNetwork).toBeUndefined();
    expect(opts?.outboundCidrAllowlist?.length).toBeGreaterThan(10);
    expect(opts?.outboundCidrAllowlist).not.toContain('169.254.0.0/16');
  });

  it('an open plan with a hostname deny is refused before any call (fail closed)', async () => {
    const { provider, mock } = modalOver();
    const e = await errOf(
      provider.create(specOf({ egress: { mode: 'open', honoured: true, deny: ['x.example'] } })),
    );
    expect(e).toMatchObject({ code: 'unsupported' });
    expect(mock.calls).toEqual([]);
  });

  it('passes a region pin and the configured gpu and template', async () => {
    const { provider, mock } = modalOver({ config: { gpu: 'T4:2', template: 'python:3.12' } });
    const h = await provider.create(specOf({ region: 'us-east' }));
    expect(h.region).toBe('us-east');
    expect(callsOf(mock.calls, 'create')[0]?.args[0]).toMatchObject({
      regions: ['us-east'],
      gpu: 'T4:2',
      image: { registry: 'python:3.12', withTools: false },
    });
  });

  it('refuses a malformed gpu setting before any call', async () => {
    const { provider, mock } = modalOver({ config: { gpu: 'a100; rm -rf' } });
    expect(await errOf(provider.create(specOf()))).toMatchObject({ code: 'unsupported' });
    expect(mock.calls).toEqual([]);
  });

  it('a seed snapshot creates from that image and skips the mkdir', async () => {
    const { provider, mock } = modalOver();
    const src = await provider.create(specOf());
    const snap = await provider.snapshot?.(src, null);
    const before = callsOf(mock.calls, 'run').length;
    await provider.create(specOf({ fromSnapshot: snap?.snapshotRef ?? '' }));
    expect(callsOf(mock.calls, 'create').at(-1)?.args[0]).toMatchObject({
      image: { imageId: snap?.snapshotRef },
    });
    expect(callsOf(mock.calls, 'run')).toHaveLength(before);
  });

  it('a missing seed image is snapshot_expired', async () => {
    const { provider } = modalOver();
    expect(await errOf(provider.create(specOf({ fromSnapshot: 'im-nope' })))).toMatchObject({
      code: 'snapshot_expired',
    });
  });
});

describe('Modal exec', () => {
  it('runs the command under sh -c in the workspace root with only this call env', async () => {
    const { provider, mock } = modalOver();
    const h = await provider.create(specOf());
    const out = await collectExec(provider.exec(h, 'echo "$X"', { env: { X: 'hi' } }));
    expect(out.stdout).toBe('hi\n');
    expect(out.code).toBe(0);
    const run = callsOf(mock.calls, 'run').at(-1);
    expect(run?.args[1]).toEqual(['sh', '-c', 'echo "$X"']);
    expect(run?.args[2]).toMatchObject({ env: { X: 'hi' }, workdir: SANDBOX_WORKSPACE_ROOT });
  });

  it('forwards cwd, stdin and the timeout', async () => {
    const { provider, mock } = modalOver();
    const h = await provider.create(specOf());
    await collectExec(
      provider.exec(h, 'cat', { env: {}, cwd: '/tmp', stdin: 'abc', timeoutMs: 5_000 }),
    );
    expect(callsOf(mock.calls, 'run').at(-1)?.args[2]).toMatchObject({
      workdir: '/tmp',
      stdin: 'abc',
      timeoutMs: 5_000,
    });
  });

  it('a non-zero exit is a result; an ended box is a typed not_found', async () => {
    const { provider } = modalOver();
    const h = await provider.create(specOf());
    expect((await collectExec(provider.exec(h, 'false', { env: {} }))).code).not.toBe(0);
    await provider.destroy(h);
    const e = await errOf(collectExec(provider.exec(h, 'echo x', { env: {} })));
    expect(e).toMatchObject({ code: 'not_found' });
  });
});

describe('Modal hibernate and restore', () => {
  it('snapshots the filesystem with the 30 day ttl, THEN terminates; the image rides in snapshotRef', async () => {
    const { provider, mock } = modalOver();
    const h = await provider.create(specOf());
    mock.calls.length = 0;
    const res = await provider.hibernate(h, 'filesystem');
    expect(mock.calls.map((c) => c.method).filter((m) => m !== 'poll')).toEqual([
      'snapshotFilesystem',
      'terminate',
    ]);
    expect(callsOf(mock.calls, 'snapshotFilesystem')[0]?.args[1]).toEqual({ ttlMs: 30 * DAY });
    expect(res.performed).toBe('filesystem');
    expect(res.handle.providerId).toBe(h.providerId);
    expect(res.handle.snapshotRef).toMatch(/^fake-snap-/);
    expect(await provider.status(res.handle)).toBe('hibernated');
  });

  it('performs filesystem even when memory is asked for', async () => {
    const { provider } = modalOver();
    const h = await provider.create(specOf());
    expect((await provider.hibernate(h, 'memory')).performed).toBe('filesystem');
  });

  it('uses the configured snapshot ttl for the image and the capability', async () => {
    const { provider, mock } = modalOver({ config: { snapshotTtlHours: '48' } });
    expect(provider.capabilities.snapshotTtlMs).toBe(48 * 3_600_000);
    const h = await provider.create(specOf());
    await provider.hibernate(h, 'filesystem');
    expect(callsOf(mock.calls, 'snapshotFilesystem')[0]?.args[1]).toEqual({
      ttlMs: 48 * 3_600_000,
    });
  });

  it('falls back to 30 days for a bad ttl setting', () => {
    for (const bad of ['0', '-1', 'abc', '']) {
      expect(
        modalOver({ config: { snapshotTtlHours: bad } }).provider.capabilities.snapshotTtlMs,
      ).toBe(30 * DAY);
    }
  });

  it('restore creates a NEW box from the image with the new spec; processes never survive', async () => {
    const { provider, mock } = modalOver();
    const spec = specOf({ egress: { mode: 'allowHosts', hosts: ['github.com'], honoured: true } });
    const h = await provider.create(specOf());
    await collectExec(provider.exec(h, 'echo kept > f.txt', { env: {} }));
    const hib = await provider.hibernate(h, 'filesystem');
    const res = await provider.restore(hib.handle, spec);
    expect(res.processesPreserved).toBe(false);
    expect(res.handle.providerId).not.toBe(h.providerId);
    expect(res.handle.snapshotRef).toBe(hib.handle.snapshotRef); // the source image stays the row ref
    expect(callsOf(mock.calls, 'create').at(-1)?.args[0]).toMatchObject({
      image: { imageId: hib.handle.snapshotRef },
      outboundDomainAllowlist: ['github.com'],
    });
    expect((await collectExec(provider.exec(res.handle, 'cat f.txt', { env: {} }))).stdout).toBe(
      'kept\n',
    );
    expect(await provider.status(res.handle)).toBe('running');
  });

  it('an expired image is snapshot_expired on restore, and the box keeps no image to retry', async () => {
    const { provider, mock } = modalOver();
    const h = await provider.create(specOf());
    const hib = await provider.hibernate(h, 'filesystem');
    mock.goneImages.add(hib.handle.snapshotRef ?? '');
    expect(await errOf(provider.restore(hib.handle, specOf()))).toMatchObject({
      code: 'snapshot_expired',
      retryable: false,
    });
    expect(await provider.status(hib.handle)).toBe('gone');
  });

  it('a restore without a recorded image is not_found', async () => {
    const { provider } = modalOver();
    const h = await provider.create(specOf());
    expect(await errOf(provider.restore(h, specOf()))).toMatchObject({ code: 'not_found' });
  });

  it('hibernating a box that is already gone is not_found (the manager marks it lost)', async () => {
    const { provider, mock } = modalOver();
    const h = await provider.create(specOf());
    mock.fake.control.vanish(h.providerId);
    expect(await errOf(provider.hibernate(h, 'filesystem'))).toMatchObject({ code: 'not_found' });
  });

  it('a failed terminate leaves the box running and drops the image it just took', async () => {
    const { provider, mock } = modalOver();
    const h = await provider.create(specOf());
    mock.faults.terminateFails = 1;
    expect(await errOf(provider.hibernate(h, 'filesystem'))).toMatchObject({
      code: 'unavailable',
    });
    expect(mock.goneImages.size).toBe(1);
    expect(await provider.status(h)).toBe('running');
  });

  it('the adapter leaves the restore source image to the manager when the box next hibernates', async () => {
    const { provider, mock } = modalOver();
    const h = await provider.create(specOf());
    const first = await provider.hibernate(h, 'filesystem');
    const restored = await provider.restore(first.handle, specOf());
    expect(mock.goneImages.has(first.handle.snapshotRef ?? '')).toBe(false);
    const second = await provider.hibernate(restored.handle, 'filesystem');
    // The manager drops the superseded ref after its ledger write (checkpoint.ts `take`); the
    // adapter keeps no map of consumed images, so nothing is deleted here.
    expect(mock.goneImages.has(first.handle.snapshotRef ?? '')).toBe(false);
    expect(mock.goneImages.has(second.handle.snapshotRef ?? '')).toBe(false);
  });
});

describe('Modal destroy and status', () => {
  it('destroy terminates, is idempotent, and status is gone', async () => {
    const { provider } = modalOver();
    const h = await provider.create(specOf());
    await provider.destroy(h);
    await provider.destroy(h);
    expect(await provider.status(h)).toBe('gone');
  });

  it('an already-ended box is a success whatever error terminate gives', async () => {
    const { provider, mock } = modalOver();
    const h = await provider.create(specOf());
    await provider.destroy(h);
    mock.faults.terminateConflicts = true;
    await provider.destroy(h);
    mock.faults.pollThrowsNotFound = true;
    expect(await provider.status(h)).toBe('gone');
  });

  it('a terminate that fails on a live box is thrown, not swallowed', async () => {
    const { provider, mock } = modalOver();
    const h = await provider.create(specOf());
    mock.faults.terminateFails = 1;
    expect(await errOf(provider.destroy(h))).toMatchObject({ code: 'unavailable' });
  });

  it('destroying a hibernated row deletes its image (the reaper path)', async () => {
    const { provider, mock } = modalOver();
    const h = await provider.create(specOf());
    const hib = await provider.hibernate(h, 'filesystem');
    await provider.destroy(hib.handle);
    expect(mock.goneImages.has(hib.handle.snapshotRef ?? '')).toBe(true);
    expect(await provider.status(hib.handle)).toBe('gone');
  });

  it('an image delete failure other than not-found is logged, never thrown', async () => {
    const sink: RecordedLog[] = [];
    const { provider, mock } = modalOver({ logger: recordingLogger(sink) });
    const h = await provider.create(specOf());
    const hib = await provider.hibernate(h, 'filesystem');
    mock.client.deleteImage = async () => {
      throw Object.assign(new Error('nope'), { name: 'ClientError', code: 13 });
    };
    await provider.destroy(hib.handle);
    expect(sink.filter((l) => l.level === 'warn')).toHaveLength(1);
  });

  it('a malformed poll result is refused as unknown', async () => {
    const { provider, mock } = modalOver();
    const h = await provider.create(specOf());
    mock.faults.malformedPoll = true;
    expect(await errOf(provider.status(h))).toMatchObject({ code: 'unknown' });
  });
});

describe('Modal list', () => {
  it('returns own boxes, hides the created-at tag, and reports its stamp as createdAt', async () => {
    const { provider } = modalOver({ now: () => 5_000 });
    await provider.create(specOf());
    const [box, ...rest] = await provider.list({ 'ethos.deployment': 'd1' });
    expect(rest).toEqual([]);
    expect(box?.tags).toEqual({ 'ethos.deployment': 'd1', 'ethos.workspace': 'w1' });
    expect(box?.createdAt).toBe(5_000);
    expect(box?.state).toBe('running');
  });

  it('a box without the stamp counts as new, so the reaper never destroys it early', async () => {
    const { provider, mock } = modalOver({ now: () => 9_000 });
    await mock.fake.create(specOf({ tags: { 'ethos.deployment': 'd1' } }));
    expect((await provider.list({ 'ethos.deployment': 'd1' }))[0]?.createdAt).toBe(9_000);
  });

  it('re-filters by tag, so a server that ignores the query cannot leak another deployment', async () => {
    const { provider, mock } = modalOver();
    await provider.create(specOf());
    await provider.create(specOf({ tags: { 'ethos.deployment': 'other' } }));
    mock.faults.listIgnoresQuery = true;
    expect(await provider.list({ 'ethos.deployment': 'd1' })).toHaveLength(1);
  });

  it('a hibernated box is not listed (it is a terminated sandbox plus an image)', async () => {
    const { provider } = modalOver();
    const h = await provider.create(specOf());
    await provider.hibernate(h, 'filesystem');
    expect(await provider.list({ 'ethos.deployment': 'd1' })).toEqual([]);
  });

  it('a malformed list entry is refused as unknown', async () => {
    const { provider, mock } = modalOver();
    mock.faults.malformedList = true;
    expect(await errOf(provider.list({}))).toMatchObject({ code: 'unknown' });
  });
});

describe('Modal files and seed snapshots', () => {
  it('resolves relative paths against the workspace root', async () => {
    const { provider, mock } = modalOver();
    const h = await provider.create(specOf());
    await provider.writeFile(h, 'a/b.txt', new TextEncoder().encode('x'));
    expect(callsOf(mock.calls, 'writeFile')[0]?.args[1]).toBe(`${SANDBOX_WORKSPACE_ROOT}/a/b.txt`);
    await provider.readFile(h, '/etc/hostname').catch(() => undefined);
    expect(callsOf(mock.calls, 'readFile')[0]?.args[1]).toBe('/etc/hostname');
  });

  it('a missing file is not_found', async () => {
    const { provider } = modalOver();
    const h = await provider.create(specOf());
    expect(await errOf(provider.readFile(h, 'missing.txt'))).toMatchObject({ code: 'not_found' });
  });

  it('snapshot keeps the box running, caps the ttl at the configured one and reports expiry', async () => {
    const { provider, mock } = modalOver({ config: { snapshotTtlHours: '24' }, now: () => 1_000 });
    const h = await provider.create(specOf());
    const a = await provider.snapshot?.(h, 7 * DAY);
    const b = await provider.snapshot?.(h, 3_600_000);
    const c = await provider.snapshot?.(h, null);
    expect(
      callsOf(mock.calls, 'snapshotFilesystem').map((x) => (x.args[1] as { ttlMs: number }).ttlMs),
    ).toEqual([DAY, 3_600_000, DAY]);
    expect([a?.expiresAt, b?.expiresAt, c?.expiresAt]).toEqual([
      1_000 + DAY,
      1_000 + 3_600_000,
      1_000 + DAY,
    ]);
    expect(callsOf(mock.calls, 'terminate')).toHaveLength(0);
    expect(await provider.status(h)).toBe('running');
  });
});

describe('Modal leaves no mark of the unsupported', () => {
  it('has no touch, fork or exposePort (Modal cannot extend an idle timeout; ports are off)', () => {
    const { provider } = modalOver();
    expect(provider.touch).toBeUndefined();
    expect(provider.fork).toBeUndefined();
    expect(provider.exposePort).toBeUndefined();
  });
});

describe('Modal over a fresh mock', () => {
  it('keeps no state across mocks', async () => {
    const a = createMockModal();
    const b = createMockModal();
    await modalOver({ mock: a }).provider.create(specOf());
    expect(b.calls).toEqual([]);
  });
});
