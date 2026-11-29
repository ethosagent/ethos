// The backend feeds the activity feed only scrubbed text (plan 08 Task 1.5.1):
// a bound secret never reaches an exec-start or exec-chunk, even split across
// chunks or on stderr; an unbound token-shaped string is redacted by the
// feed's second pass; exec-end always follows, with the code and a duration.
import type { ExecChunk, SandboxProvider, SecretsResolver } from '@ethosagent/types';
import { describe, expect, it } from 'vitest';
import type { SandboxActivityEvent } from '../activity-feed';
import { SandboxExecutionBackend } from '../backend';
import { collectExec } from '../testing';
import { setup } from './manager-helpers';

const TOKEN = 'ghp_bound_secret_value_1234567890';
const UNBOUND = `ghp_${'Zx9Yw8Vu7T'.repeat(4)}`;

const secrets: SecretsResolver = {
  get: async (ref) => (ref === 'vault/github' ? TOKEN : null),
  set: async () => undefined,
  delete: async () => undefined,
  list: async () => ['vault/github'],
};

/** Wrap a provider so every output chunk arrives in two halves (a value split across chunks). */
function splitting(inner: SandboxProvider): SandboxProvider {
  return new Proxy(inner, {
    get(target, prop, recv) {
      if (prop !== 'exec') return Reflect.get(target, prop, recv);
      return (...[h, cmd, o]: Parameters<SandboxProvider['exec']>) =>
        (async function* (): AsyncGenerator<ExecChunk> {
          for await (const c of target.exec(h, cmd, o)) {
            if (c.stream === 'exit') {
              yield c;
              continue;
            }
            const mid = Math.floor(c.data.length / 2);
            yield { stream: c.stream, data: c.data.slice(0, mid) };
            yield { stream: c.stream, data: c.data.slice(mid) };
          }
        })();
    },
  });
}

function rig() {
  let now = 5_000;
  const base = setup({ mode: 'memory' });
  const s = setup({ mode: 'memory' }, { provider: splitting(base.fake) });
  const backend = new SandboxExecutionBackend({
    manager: s.manager,
    env: { GITHUB_TOKEN: 'vault/github' },
    secrets,
    clock: () => (now += 7),
  });
  const run = (cmd: string) => collectExec(backend.exec(cmd, { workspaceKey: 'goal:a' }));
  const events = () => s.manager.activity.tail('goal:a', 500);
  return { ...s, backend, run, events };
}

const text = (events: SandboxActivityEvent[]) => JSON.stringify(events);

describe('backend → activity feed (plan 08 Task 1.5.1)', () => {
  it('never records a bound token: not in the command, split stdout, or stderr', async () => {
    const { run, events } = rig();
    // The fake prints a missing file's name on stderr: the token goes to stderr that way.
    const out = await run(`echo $GITHUB_TOKEN; cat /nope-$GITHUB_TOKEN; echo literal-${TOKEN}`);
    expect(out.stdout).not.toContain(TOKEN);
    expect(out.stderr).toContain('‹secret:GITHUB_TOKEN›');
    await run('printf "%s\\n" "$GITHUB_TOKEN" > /workspace/t && cat /workspace/t');
    const all = events();
    expect(all.some((e) => e.kind === 'exec-chunk')).toBe(true);
    expect(text(all)).not.toContain(TOKEN);
    expect(text(all)).toContain('‹secret:GITHUB_TOKEN›');
    expect(all.some((e) => e.kind === 'exec-chunk' && e.stream === 'stderr')).toBe(true);
    const start = all.find((e) => e.kind === 'exec-start');
    expect(start?.kind === 'exec-start' && start.command).toContain(
      'literal-‹secret:GITHUB_TOKEN›',
    );
  });

  it('redacts a token the operator never bound (the second pass)', async () => {
    const { run, events } = rig();
    await run(`echo ${UNBOUND}`);
    expect(text(events())).not.toContain(UNBOUND);
  });

  it('exec-end carries the exit code and a duration, also for a failing exec', async () => {
    const { run, events } = rig();
    await run('echo ok');
    await run('false');
    const ends = events().filter((e) => e.kind === 'exec-end');
    expect(ends.map((e) => (e.kind === 'exec-end' ? e.code : null))).toEqual([0, 1]);
    for (const e of ends) if (e.kind === 'exec-end') expect(e.durationMs).toBeGreaterThan(0);
  });

  it('a thrown exec still records exec-end (code -1)', async () => {
    const { backend, events, manager } = rig();
    await collectExec(backend.exec('echo first', { workspaceKey: 'goal:a' }));
    await expect(
      collectExec(backend.exec('cat', { workspaceKey: 'goal:a', signal: AbortSignal.abort() })),
    ).rejects.toThrow();
    const last = manager.activity.tail('goal:a', 1)[0];
    expect(last?.kind).toBe('exec-end');
    expect(last?.kind === 'exec-end' && last.code).toBe(-1);
    expect(events().filter((e) => e.kind === 'exec-start')).toHaveLength(2);
  });

  it('chunks name their exec-start', async () => {
    const { run, events } = rig();
    await run('echo one');
    const all = events();
    const start = all.find((e) => e.kind === 'exec-start');
    const chunk = all.find((e) => e.kind === 'exec-chunk');
    expect(chunk?.kind === 'exec-chunk' && chunk.exec).toBe(start?.seq);
    expect(chunk?.kind === 'exec-chunk' && chunk.data).toBe('one\n');
  });
});
