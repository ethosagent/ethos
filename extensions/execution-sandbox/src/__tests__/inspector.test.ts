// The inspector's lease, wake and scrub rules (plan 08 Task 1.5.2), on the
// fake provider. Commands here are hand-written; the real templates are
// pinned in extensions/tools-sandbox (argv.test.ts, git-flags.test.ts).
import type { SandboxProvider, SecretsResolver } from '@ethosagent/types';
import { describe, expect, it } from 'vitest';
import { createSandboxInspector, type InspectAction } from '../inspect';
import { collectExec } from '../testing';
import { setup } from './manager-helpers';

const TOKEN = 'ghp_bound_inspect_secret_123';
const UNBOUND = `ghp_${'Qw3Er4Ty5U'.repeat(4)}`;
const secrets: SecretsResolver = {
  get: async (ref) => (ref === 'vault/gh' ? TOKEN : null),
  set: async () => undefined,
  delete: async () => undefined,
  list: async () => [],
};
const inside = (p: string) => p === '/workspace' || p.startsWith('/workspace/');
const resolve = (path: string) => ({ command: `realpath -e -- "${path}"`, accept: inside });
const cat = (path: string, maxBytes = 65536): InspectAction => ({
  type: 'read',
  path,
  resolve: resolve(path),
  maxBytes,
});
const tail = (path: string): InspectAction => ({
  type: 'exec',
  command: `tail -n "50" -- "${path}"`,
  resolve: resolve(path),
  maxChars: 100_000,
});

/** Gates: `exec` of a command containing GATED, and `readFile`, wait until released. */
function gates(inner: SandboxProvider) {
  const gate = () => {
    let open: () => void = () => undefined;
    const p = new Promise<void>((r) => {
      open = r;
    });
    return { p, open: () => open() };
  };
  let exec = gate();
  let read: ReturnType<typeof gate> | null = null;
  const provider: SandboxProvider = {
    ...inner,
    capabilities: inner.capabilities,
    exec(h, cmd, o) {
      return (async function* () {
        if (cmd.includes('GATED')) await exec.p;
        yield* inner.exec(h, cmd, o);
      })();
    },
    async readFile(h, path) {
      if (read) await read.p;
      return inner.readFile(h, path);
    },
  };
  return {
    provider,
    holdReads: () => {
      read = gate();
      return read;
    },
    releaseExec: () => exec.open(),
    resetExec: () => {
      exec = gate();
    },
  };
}

function rig(mode: 'memory' | 'filesystem' = 'filesystem') {
  const base = setup({ mode });
  const g = gates(base.fake);
  const s = setup({ mode }, { provider: g.provider });
  const inspector = createSandboxInspector({ env: { GITHUB_TOKEN: 'vault/gh' }, secrets });
  const run = async (key: string, cmd: string) => {
    const { chunks } = await s.manager.exec(key, cmd, { env: { GITHUB_TOKEN: TOKEN } });
    return collectExec(chunks);
  };
  return { ...s, fake: base.fake, g, inspector, run };
}

describe('sandbox inspector (plan 08 Task 1.5.2)', () => {
  it('reads beside an in-flight goal exec without blocking it or touching lastExecAt', async () => {
    const { manager, inspector, run, g } = rig();
    await run('goal:a', 'echo hello > /workspace/a.txt');
    const before = manager.row('goal:a')?.lastExecAt;
    const goalExec = run('goal:a', 'echo GATED');
    await new Promise((r) => setTimeout(r, 5));
    expect(manager.inFlightCount('goal:a')).toBe(1);
    const out = await inspector.inspect(manager, 'goal:a', cat('/workspace/a.txt'), {
      wake: false,
    });
    expect(out).toEqual({ status: 'ok', text: 'hello\n', truncated: false });
    expect(manager.row('goal:a')?.lastExecAt).toBe(before);
    g.releaseExec();
    expect((await goalExec).stdout).toBe('GATED\n');
  });

  it('a hibernate requested during an inspect waits for it', async () => {
    const { manager, inspector, run, g, fake } = rig();
    g.releaseExec();
    await run('goal:a', 'echo hi > /workspace/a.txt');
    const reads = g.holdReads();
    const pending = inspector.inspect(manager, 'goal:a', cat('/workspace/a.txt'), { wake: false });
    await new Promise((r) => setTimeout(r, 5));
    const hib = manager.hibernate('goal:a', 'idle');
    await new Promise((r) => setTimeout(r, 5));
    expect(fake.calls.some((c) => c.method === 'hibernate')).toBe(false);
    reads.open();
    expect((await pending).status).toBe('ok');
    expect(await hib).toBe(true);
    expect(manager.row('goal:a')?.state).toBe('hibernated');
  });

  it('a hibernated workspace answers from the ledger and feed with zero provider calls', async () => {
    const { manager, inspector, run, fake, g } = rig();
    g.releaseExec();
    await run('goal:a', 'echo hi > /workspace/a.txt');
    await manager.hibernate('goal:a', 'idle');
    const calls = fake.calls.length;
    for (const action of [cat('/workspace/a.txt'), tail('/workspace/a.txt')]) {
      const out = await inspector.inspect(manager, 'goal:a', action, { wake: false });
      expect(out.status).toBe('asleep');
      if (out.status === 'asleep') {
        expect(out.text).toContain('workspace goal:a is hibernated');
        expect(out.text).toContain('hibernated (idle, filesystem)');
      }
    }
    const act = await inspector.inspect(
      manager,
      'goal:a',
      { type: 'activity', lines: 10 },
      { wake: false },
    );
    expect(act.status === 'ok' && act.text).toContain('· created');
    expect(fake.calls.length).toBe(calls);
  });

  it('wake: true restores exactly once; a goal key is parked again, a session key is not', async () => {
    const { manager, inspector, run, fake, g } = rig();
    g.releaseExec();
    await run('goal:a', 'echo hi > /workspace/a.txt');
    await run('session:s', 'echo s > /workspace/s.txt');
    await manager.hibernate('goal:a', 'idle');
    await manager.hibernate('session:s', 'idle');
    const out = await inspector.inspect(manager, 'goal:a', cat('/workspace/a.txt'), { wake: true });
    expect(out).toMatchObject({ status: 'ok', text: 'hi\n' });
    expect(fake.calls.filter((c) => c.method === 'restore')).toHaveLength(1);
    expect(manager.row('goal:a')?.state).toBe('hibernated');
    expect(manager.row('goal:a')?.holder).toBeNull();
    await inspector.inspect(manager, 'session:s', cat('/workspace/s.txt'), { wake: true });
    expect(manager.row('session:s')?.state).toBe('running');
  });

  it('masks a bound secret and an unbound token in cat and tail output', async () => {
    const { manager, inspector, run, g } = rig();
    g.releaseExec();
    await run('goal:a', `printf "%s\\n%s\\n" "$GITHUB_TOKEN" "${UNBOUND}" > /workspace/t.txt`);
    for (const action of [cat('/workspace/t.txt'), tail('/workspace/t.txt')]) {
      const out = await inspector.inspect(manager, 'goal:a', action, { wake: false });
      const text = out.status === 'ok' ? out.text : '';
      expect(text).toContain('‹secret:GITHUB_TOKEN›');
      expect(text).not.toContain(TOKEN);
      expect(text).not.toContain(UNBOUND);
    }
  });

  it('truncates a cat over maxBytes, refuses binary, and refuses a path that resolves outside', async () => {
    const { manager, inspector, run, fake, g } = rig();
    g.releaseExec();
    await run('goal:a', 'echo 0123456789 > /workspace/big.txt');
    const big = await inspector.inspect(manager, 'goal:a', cat('/workspace/big.txt', 4), {
      wake: false,
    });
    expect(big).toEqual({ status: 'ok', text: '0123', truncated: true });
    const h = await manager.ensureRunning('goal:a');
    await fake.writeFile(h, '/workspace/bin', new Uint8Array([0x7f, 0x45, 0, 1]));
    const bin = await inspector.inspect(manager, 'goal:a', cat('/workspace/bin'), { wake: false });
    expect(bin).toEqual({ status: 'refused', reason: 'binary file; not shown' });
    const outside: InspectAction = {
      type: 'read',
      path: '/workspace/big.txt',
      resolve: { command: 'echo /etc/shadow', accept: inside },
      maxBytes: 10,
    };
    expect(await inspector.inspect(manager, 'goal:a', outside, { wake: false })).toEqual({
      status: 'refused',
      reason: 'the path resolves outside the workspace',
    });
    const missing = await inspector.inspect(manager, 'goal:a', cat('/workspace/nope'), {
      wake: false,
    });
    expect(missing).toEqual({ status: 'refused', reason: 'no such path' });
  });

  it('a guard verdict refuses before the command runs', async () => {
    const { manager, inspector, run, g } = rig();
    g.releaseExec();
    await run('goal:a', 'true');
    const out = await inspector.inspect(
      manager,
      'goal:a',
      {
        type: 'exec',
        command: 'echo x > /workspace/ran',
        guard: { command: 'true', verdict: (code) => (code === 0 ? 'guarded' : null) },
        maxChars: 100,
      },
      { wake: false },
    );
    expect(out).toEqual({ status: 'refused', reason: 'guarded' });
    expect((await run('goal:a', 'ls /workspace')).stdout).not.toContain('ran');
  });

  it('a key with no row is not-found', async () => {
    const { manager, inspector } = rig();
    expect(
      await inspector.inspect(manager, 'goal:none', cat('/workspace/a'), { wake: true }),
    ).toEqual({ status: 'not-found' });
  });

  it('maxLines keeps that many lines and marks the output truncated', async () => {
    const { manager, inspector, run, g } = rig();
    g.releaseExec();
    await run('goal:a', 'true');
    const lines = (n: number): InspectAction => ({
      type: 'exec',
      command: 'printf "a\\nb\\nc\\n"',
      maxChars: 100,
      maxLines: n,
    });
    expect(await inspector.inspect(manager, 'goal:a', lines(2), { wake: false })).toEqual({
      status: 'ok',
      text: 'a\nb\n',
      truncated: true,
    });
    expect(await inspector.inspect(manager, 'goal:a', lines(3), { wake: false })).toEqual({
      status: 'ok',
      text: 'a\nb\nc\n',
      code: 0,
      truncated: false,
    });
  });

  it('a failed re-hibernate after a woken goal read is logged, never thrown over the result', async () => {
    const warned: string[] = [];
    const logger = {
      debug: () => undefined,
      info: () => undefined,
      warn: (msg: string) => warned.push(msg),
      error: () => undefined,
    };
    const s = setup({ mode: 'filesystem' }, { logger: logger as never });
    const inspector = createSandboxInspector({ env: {}, secrets });
    const { chunks } = await s.manager.exec('goal:w', 'echo hi > /workspace/w.txt', { env: {} });
    await collectExec(chunks);
    await s.manager.hibernate('goal:w', 'idle');
    s.manager.hibernate = async () => {
      throw new Error('boom');
    };
    const out = await inspector.inspect(s.manager, 'goal:w', cat('/workspace/w.txt'), {
      wake: true,
    });
    expect(out).toMatchObject({ status: 'ok', text: 'hi\n' });
    expect(warned).toEqual(['sandbox: re-hibernate after inspect failed']);
  });
});
