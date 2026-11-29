// What the AgentCore provider sends to the SDK facade, and how it narrows what comes back
// (plan 08 Task 2.4). Everything runs over the recorder; no AWS call is made.
import { collectExec } from '@ethosagent/execution-sandbox/testing';
import { SandboxProviderError } from '@ethosagent/types';
import { describe, expect, it } from 'vitest';
import {
  AGENTCORE_ACCESS_KEY_ID_REF,
  AGENTCORE_DEFAULT_INTERPRETER,
  AGENTCORE_SECRET_ACCESS_KEY_REF,
  AGENTCORE_SESSION_TOKEN_REF,
  createAgentCoreSandboxProvider,
} from '../index';
import { decodeSessionName } from '../map';
import {
  ACCESS_KEY_ID,
  agentcoreOver,
  goodSecrets,
  MOUNT,
  memorySecrets,
  SECRET_ACCESS_KEY,
  silentLogger,
  specOf,
} from './helpers';
import { createMockAgentCore } from './mock-agentcore';

const reject = async (p: Promise<unknown>) => {
  try {
    await p;
  } catch (e) {
    return e instanceof SandboxProviderError ? e : null;
  }
  return null;
};
const methods = (m: { calls: Array<{ method: string }> }) => m.calls.map((c) => c.method);

describe('credentials and config', () => {
  it('passes the vault values to the client factory, with the region and interpreter id', async () => {
    const secrets = goodSecrets({ [AGENTCORE_SESSION_TOKEN_REF]: 'tok' });
    const { provider, mock } = agentcoreOver({ secrets });
    await provider.create(specOf());
    expect(mock.connections).toEqual([
      {
        region: 'us-east-1',
        credentials: {
          accessKeyId: ACCESS_KEY_ID,
          secretAccessKey: SECRET_ACCESS_KEY,
          sessionToken: 'tok',
        },
        codeInterpreterId: AGENTCORE_DEFAULT_INTERPRETER,
      },
    ]);
    expect(secrets.reads).toEqual(
      expect.arrayContaining([
        AGENTCORE_ACCESS_KEY_ID_REF,
        AGENTCORE_SECRET_ACCESS_KEY_REF,
        AGENTCORE_SESSION_TOKEN_REF,
      ]),
    );
  });

  it('omits sessionToken when none is stored, and honours codeInterpreterId', async () => {
    const { provider, mock } = agentcoreOver({ config: { codeInterpreterId: 'mine-abc' } });
    await provider.create(specOf());
    expect(mock.connections[0]?.credentials).toEqual({
      accessKeyId: ACCESS_KEY_ID,
      secretAccessKey: SECRET_ACCESS_KEY,
    });
    expect(mock.connections[0]?.codeInterpreterId).toBe('mine-abc');
  });

  it('is unavailable, and create refuses with auth, without credentials or region', async () => {
    const noKeys = agentcoreOver({ secrets: memorySecrets() });
    expect(await noKeys.provider.isAvailable()).toBe(false);
    const e = await reject(noKeys.provider.create(specOf()));
    expect(e?.code).toBe('auth');
    expect(noKeys.mock.calls).toEqual([]);

    const onlyId = agentcoreOver({
      secrets: memorySecrets({ [AGENTCORE_ACCESS_KEY_ID_REF]: 'a' }),
    });
    expect(await onlyId.provider.isAvailable()).toBe(false);

    const mock = createMockAgentCore();
    const noRegion = createAgentCoreSandboxProvider(
      { config: {}, secrets: goodSecrets(), logger: silentLogger },
      { client: mock.factory },
    );
    expect(await noRegion.isAvailable()).toBe(false);
    expect((await reject(noRegion.create(specOf())))?.code).toBe('unavailable');
    expect(mock.calls).toEqual([]);
  });

  it('a credential set after a failed create is picked up', async () => {
    const secrets = memorySecrets();
    const { provider } = agentcoreOver({ secrets });
    expect((await reject(provider.create(specOf())))?.code).toBe('auth');
    await secrets.set(AGENTCORE_ACCESS_KEY_ID_REF, ACCESS_KEY_ID);
    await secrets.set(AGENTCORE_SECRET_ACCESS_KEY_REF, SECRET_ACCESS_KEY);
    expect(await provider.isAvailable()).toBe(true);
    await provider.create(specOf());
  });

  it('refuses a bad networkMode or workspaceMount when the factory runs', () => {
    const build = (config: Record<string, string>) => () =>
      createAgentCoreSandboxProvider(
        { config, secrets: goodSecrets(), logger: silentLogger },
        { client: createMockAgentCore().factory },
      );
    expect(build({ networkMode: 'wide' })).toThrow(SandboxProviderError);
    expect(build({ workspaceMount: 'efs|x' })).toThrow(SandboxProviderError);
  });

  it('refuses a region pin that is not the configured region, before any call', async () => {
    const { provider, mock } = agentcoreOver();
    expect((await reject(provider.create(specOf({ region: 'eu-west-1' }))))?.code).toBe('region');
    expect(mock.calls).toEqual([]);
    await provider.create(specOf({ region: 'us-east-1' }));
  });
});

describe('create', () => {
  it('starts one session whose timeout is min(maxSession, backstop) and whose name carries the tags', async () => {
    const { provider, mock } = agentcoreOver();
    const h = await provider.create(specOf({ backstopIdleMs: 900_000 }));
    const start = mock.calls.find((c) => c.method === 'startSession')?.args[0] as {
      name: string;
      sessionTimeoutSeconds: number;
      clientToken: string;
      mount?: unknown;
    };
    expect(start.sessionTimeoutSeconds).toBe(900);
    expect(decodeSessionName(start.name)).toEqual({
      'ethos.deployment': 'd1',
      'ethos.workspace': 'w1',
    });
    expect(start.clientToken).toMatch(/^[0-9a-f-]{36}$/);
    expect(start.mount).toBeUndefined();
    expect(h.providerId).toMatch(/^fake-/);
  });

  it('caps the timeout at 8 hours', async () => {
    const { provider, mock } = agentcoreOver();
    await provider.create(specOf({ backstopIdleMs: 99 * 3_600_000 }));
    const start = mock.calls.find((c) => c.method === 'startSession')?.args[0] as {
      sessionTimeoutSeconds: number;
    };
    expect(start.sessionTimeoutSeconds).toBe(28_800);
  });

  it('creates the workspace root', async () => {
    const { provider, mock } = agentcoreOver();
    await provider.create(specOf());
    const run = mock.calls.find((c) => c.method === 'run');
    expect(run?.args[1]).toBe('mkdir -p /workspace');
  });

  it('stops a session whose workspace mkdir failed', async () => {
    const { provider, mock } = agentcoreOver();
    const real = mock.client.run;
    mock.client.run = async () => ({ exitCode: 1 });
    expect(await reject(provider.create(specOf()))).not.toBeNull();
    mock.client.run = real;
    expect(methods(mock)).toContain('stopSession');
    expect(await mock.fake.list({})).toEqual([]);
  });

  it('maps a throttled start to a retryable quota error', async () => {
    const { provider, mock } = agentcoreOver();
    mock.faults.startThrottled = true;
    const e = await reject(provider.create(specOf()));
    expect([e?.code, e?.retryable]).toEqual(['quota', true]);
  });

  it('refuses a start response that is not a session', async () => {
    const { provider, mock } = agentcoreOver();
    mock.client.startSession = async () => ({ nope: true });
    expect((await reject(provider.create(specOf())))?.code).toBe('unknown');
  });
});

describe('egress and the interpreter network mode', () => {
  it('refuses a block plan on a PUBLIC interpreter before starting a session', async () => {
    const { provider, mock } = agentcoreOver({ config: { networkMode: 'PUBLIC' } });
    mock.interpreter.mode = 'PUBLIC';
    expect((await reject(provider.create(specOf())))?.code).toBe('unsupported');
    expect(methods(mock)).not.toContain('startSession');
  });

  it('PUBLIC refuses an open plan too: the metadata floor cannot be enforced', async () => {
    const { provider, mock } = agentcoreOver({ config: { networkMode: 'PUBLIC' } });
    mock.interpreter.mode = 'PUBLIC';
    const e = await reject(provider.create(specOf({ egress: { mode: 'open', honoured: true } })));
    expect(e?.code).toBe('unsupported');
    expect(e?.message).toContain('acceptUnfilteredEgress');
    expect(methods(mock)).not.toContain('startSession');
  });

  it('PUBLIC with acceptUnfilteredEgress runs and declares egress none', async () => {
    const { provider, mock } = agentcoreOver({
      config: { networkMode: 'PUBLIC', acceptUnfilteredEgress: 'true' },
    });
    mock.interpreter.mode = 'PUBLIC';
    expect(provider.capabilities.egress).toBe('none');
    await provider.create(specOf({ egress: { mode: 'block', honoured: false } }));
    expect(methods(mock)).toContain('startSession');
  });

  it('an open plan on a SANDBOX interpreter runs (narrower), a block plan runs', async () => {
    const { provider } = agentcoreOver();
    await provider.create(specOf({ egress: { mode: 'open', honoured: true } }));
    await provider.create(specOf());
  });

  it('refuses when the real interpreter mode differs from the configured one', async () => {
    const { provider, mock } = agentcoreOver({ config: { codeInterpreterId: 'mine-abc' } });
    mock.interpreter.mode = 'PUBLIC'; // configured SANDBOX, real PUBLIC
    const e = await reject(provider.create(specOf()));
    expect(e?.code).toBe('unsupported');
    expect(e?.message).toContain('PUBLIC');
    expect(methods(mock)).not.toContain('startSession');
  });

  it('a custom interpreter that cannot be read fails; the managed aws.* one trusts the setting', async () => {
    const custom = agentcoreOver({ config: { codeInterpreterId: 'mine-abc' } });
    custom.mock.interpreter.fail = true;
    expect((await reject(custom.provider.create(specOf())))?.code).toBe('not_found');

    const managed = agentcoreOver();
    managed.mock.interpreter.fail = true;
    await managed.provider.create(specOf());
    managed.mock.interpreter.malformed = true;
    const m2 = agentcoreOver();
    m2.mock.interpreter.malformed = true;
    await m2.provider.create(specOf());
  });

  it('reads the interpreter once for many creates', async () => {
    const { provider, mock } = agentcoreOver();
    await provider.create(specOf());
    await provider.create(specOf());
    expect(methods(mock).filter((m) => m === 'getInterpreter')).toHaveLength(1);
  });
});

describe('exec', () => {
  it('runs in the workspace root by default, with this call env only, ending in an exit chunk', async () => {
    const { provider, mock } = agentcoreOver();
    const h = await provider.create(specOf());
    const out = await collectExec(provider.exec(h, 'echo "v=$K"', { env: { K: 'one' } }));
    expect(out).toEqual({ stdout: 'v=one\n', stderr: '', code: 0 });
    const run = mock.calls.filter((c) => c.method === 'run').at(-1);
    expect(run?.args[2]).toMatchObject({ env: { K: 'one' }, cwd: '/workspace' });
    const two = await collectExec(provider.exec(h, 'echo "v=$K"', { env: {} }));
    expect(two.stdout).toBe('v=\n');
  });

  it('passes an explicit cwd and an abort signal built from timeoutMs', async () => {
    const { provider, mock } = agentcoreOver();
    const h = await provider.create(specOf());
    await collectExec(
      provider.exec(h, 'pwd', { env: {}, cwd: '/workspace/sub', timeoutMs: 5_000 }),
    );
    const opts = mock.calls.filter((c) => c.method === 'run').at(-1)?.args[2] as {
      cwd: string;
      signal?: AbortSignal;
    };
    expect(opts.cwd).toBe('/workspace/sub');
    expect(opts.signal).toBeInstanceOf(AbortSignal);
  });

  it('refuses stdin without a call', async () => {
    const { provider, mock } = agentcoreOver();
    const h = await provider.create(specOf());
    const before = mock.calls.length;
    expect(() => provider.exec(h, 'cat', { env: {}, stdin: 'x' })).toThrow(SandboxProviderError);
    expect(mock.calls.length).toBe(before);
  });

  it('maps a session that ended to not_found after the chunks already pushed', async () => {
    const { provider } = agentcoreOver();
    const h = await provider.create(specOf());
    await provider.destroy(h);
    const chunks: unknown[] = [];
    let err: unknown;
    try {
      for await (const c of provider.exec(h, 'echo x', { env: {} })) chunks.push(c);
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(SandboxProviderError);
    expect((err as SandboxProviderError).code).toBe('not_found');
  });
});

describe('files', () => {
  it('writes then reads bytes, creating parents', async () => {
    const { provider, mock } = agentcoreOver();
    const h = await provider.create(specOf());
    const bytes = new Uint8Array([0, 1, 2, 255]);
    await provider.writeFile(h, '/workspace/deep/dir/a.bin', bytes);
    expect(Array.from(await provider.readFile(h, '/workspace/deep/dir/a.bin'))).toEqual([
      0, 1, 2, 255,
    ]);
    const mk = mock.calls.filter((c) => c.method === 'run').map((c) => c.args[1]);
    expect(mk).toContain("mkdir -p '/workspace/deep/dir'");
  });

  it('makes each parent once per session, and again only after a write into it fails (E4)', async () => {
    const { provider, mock } = agentcoreOver();
    const h = await provider.create(specOf());
    const mkdirs = () =>
      mock.calls.filter((c) => c.method === 'run' && c.args[1] === "mkdir -p '/workspace/d'");
    await provider.writeFile(h, '/workspace/d/a', new Uint8Array([1]));
    await provider.writeFile(h, '/workspace/d/b', new Uint8Array([2]));
    expect(mkdirs()).toHaveLength(1);
    const write = mock.client.writeFile.bind(mock.client);
    let failOnce = true;
    mock.client.writeFile = async (id, path, data) => {
      if (failOnce) {
        failOnce = false;
        return { isError: true, content: [{ type: 'text', text: 'no such directory' }] };
      }
      return write(id, path, data);
    };
    await provider.writeFile(h, '/workspace/d/c', new Uint8Array([3]));
    expect(mkdirs()).toHaveLength(2);
    expect(Array.from(await provider.readFile(h, '/workspace/d/c'))).toEqual([3]);
  });

  it('a missing file is not_found', async () => {
    const { provider } = agentcoreOver();
    const h = await provider.create(specOf());
    expect((await reject(provider.readFile(h, '/workspace/nope')))?.code).toBe('not_found');
  });

  it('reads a text resource and refuses a result with no content', async () => {
    const { provider, mock } = agentcoreOver();
    const h = await provider.create(specOf());
    mock.client.readFile = async () => ({
      content: [{ type: 'resource', resource: { type: 'text', text: 'héllo' } }],
    });
    expect(new TextDecoder().decode(await provider.readFile(h, '/workspace/a'))).toBe('héllo');
    mock.client.readFile = async () => ({ content: [] });
    expect((await reject(provider.readFile(h, '/workspace/a')))?.code).toBe('unknown');
    mock.client.readFile = async () => 'garbage';
    expect((await reject(provider.readFile(h, '/workspace/a')))?.code).toBe('unknown');
  });

  it('a writeFiles error result fails', async () => {
    const { provider, mock } = agentcoreOver();
    const h = await provider.create(specOf());
    mock.client.writeFile = async () => ({
      isError: true,
      content: [{ type: 'text', text: 'disk full' }],
    });
    const e = await reject(provider.writeFile(h, '/workspace/a', new Uint8Array([1])));
    expect(e?.message).toContain('disk full');
  });
});

describe('status, list, destroy', () => {
  it('status: running, then gone after destroy; destroy is idempotent', async () => {
    const { provider } = agentcoreOver();
    const h = await provider.create(specOf());
    expect(await provider.status(h)).toBe('running');
    await provider.destroy(h);
    await provider.destroy(h);
    expect(await provider.status(h)).toBe('gone');
    expect(await provider.status({ providerId: 'never-existed' })).toBe('gone');
  });

  it('list returns only boxes carrying every tag, and never a foreign session', async () => {
    const { provider } = agentcoreOver();
    const a = await provider.create(
      specOf({ tags: { 'ethos.deployment': 'd1', 'ethos.workspace': 'a' } }),
    );
    await provider.create(specOf({ tags: { 'ethos.deployment': 'd2', 'ethos.workspace': 'b' } }));
    const mine = await provider.list({ 'ethos.deployment': 'd1' });
    expect(mine.map((b) => b.handle.providerId)).toEqual([a.providerId]);
    expect(mine[0]?.tags).toEqual({ 'ethos.deployment': 'd1', 'ethos.workspace': 'a' });
    expect(mine[0]?.state).toBe('running');
    // The mock also lists a session named 'someone-elses-session': it never appears.
    expect((await provider.list({})).map((b) => b.handle.providerId)).not.toContain('foreign-1');
  });

  it('refuses malformed list and session responses', async () => {
    const { provider, mock } = agentcoreOver();
    const h = await provider.create(specOf());
    mock.faults.malformedList = true;
    expect((await reject(provider.list({})))?.code).toBe('unknown');
    mock.faults.malformedSession = true;
    expect((await reject(provider.status(h)))?.code).toBe('unknown');
  });

  it('hibernate and restore are unsupported without a mount', async () => {
    const { provider } = agentcoreOver();
    const h = await provider.create(specOf());
    expect((await reject(provider.hibernate(h, 'filesystem')))?.code).toBe('unsupported');
    expect((await reject(provider.restore(h, specOf())))?.code).toBe('unsupported');
    expect(provider.touch).toBeUndefined();
    expect(provider.snapshot).toBeUndefined();
  });
});

describe('with workspaceMount', () => {
  it('starts the session on the mount', async () => {
    const { provider, mock } = agentcoreOver({ config: { workspaceMount: MOUNT } });
    await provider.create(specOf());
    const start = mock.calls.find((c) => c.method === 'startSession')?.args[0] as {
      mount: unknown;
    };
    expect(start.mount).toMatchObject({
      kind: 'efs',
      mountPath: '/workspace',
      accessPointArn: expect.stringContaining('access-point/fsap-0abc'),
    });
  });

  it('hibernate stops the session; restore starts a new one on the mount with the files', async () => {
    const { provider, mock } = agentcoreOver({ config: { workspaceMount: MOUNT } });
    const h = await provider.create(specOf());
    await provider.writeFile(h, '/workspace/keep.txt', new TextEncoder().encode('kept'));
    const hib = await provider.hibernate(h, 'memory');
    expect(hib.performed).toBe('filesystem');
    expect(await provider.status(h)).toBe('hibernated');
    const r = await provider.restore(h, specOf());
    expect(r.processesPreserved).toBe(false);
    expect(r.handle.providerId).not.toBe(h.providerId);
    expect(new TextDecoder().decode(await provider.readFile(r.handle, '/workspace/keep.txt'))).toBe(
      'kept',
    );
    expect(methods(mock).filter((m) => m === 'startSession')).toHaveLength(2);
  });

  it('restore of a session that is still running keeps it', async () => {
    const { provider, mock } = agentcoreOver({ config: { workspaceMount: MOUNT } });
    const h = await provider.create(specOf());
    const r = await provider.restore(h, specOf());
    expect(r.handle.providerId).toBe(h.providerId);
    expect(methods(mock).filter((m) => m === 'startSession')).toHaveLength(1);
  });

  it('a destroyed session is gone, not hibernated', async () => {
    const { provider } = agentcoreOver({ config: { workspaceMount: MOUNT } });
    const h = await provider.create(specOf());
    await provider.destroy(h);
    expect(await provider.status(h)).toBe('gone');
  });
});
