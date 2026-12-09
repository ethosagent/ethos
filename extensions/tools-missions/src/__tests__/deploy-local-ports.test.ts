// Task 3.2b review round 2, fixes 1 and 2: where each docker command runs, and `env_file`.
// Enforcers: `inBox` / `onHost` and `configJson` (deploy-local.ts). The fake's box port answers
// only `config` and its host port everything else (deploy-fixtures.ts), so a command on the wrong
// port fails every test in this suite and the others.
import { describe, expect, it } from 'vitest';
import {
  CONFIG,
  CONFIG_PLAIN,
  ctx,
  deploySetup,
  IMG_A,
  IMG_C,
  LOCAL_ARGS,
  OK_RESOLVED,
  PREV,
  resolvedWith,
} from './deploy-fixtures';

const errorOf = (r: { ok: boolean; error?: string }): string => (r.ok ? '' : (r.error ?? ''));
const deployIt = (s: ReturnType<typeof deploySetup>) =>
  s.deploy.execute(LOCAL_ARGS as never, ctx());
const subOf = (args: string[]): string =>
  args[0] === 'compose' ? (args[9] ?? '') : (args[0] ?? '');

describe('the two docker ports (fix 1)', () => {
  it('`config` goes to the box, every other subcommand to the host, with an empty env', async () => {
    const s = deploySetup({ world: { containers: [PREV], tags: { 'app:1': IMG_C } } });
    expect(await deployIt(s)).toMatchObject({ ok: true });
    const rb = await s.rollback.execute(
      { ...LOCAL_ARGS, deploy_action_id: 'act1' } as never,
      ctx(),
    );
    expect(rb).toMatchObject({ ok: true });

    const seen = new Map<string, Set<string>>();
    for (const c of s.calls) {
      const sub = subOf(c.args);
      seen.set(sub, (seen.get(sub) ?? new Set()).add(c.port));
      expect(c.port).toBe(sub === 'config' ? 'box' : 'host');
      expect(c.env).toEqual({});
    }
    expect([...seen.keys()].sort()).toEqual(['config', 'image', 'inspect', 'ps', 'tag', 'up']);
    // only host calls carry stdin (the checked config); the box call reads the file itself
    expect(s.calls.filter((c) => c.port === 'box').every((c) => c.stdin === undefined)).toBe(true);
    expect(s.calls.filter((c) => c.args[9] === 'up').every((c) => c.stdin !== undefined)).toBe(
      true,
    );
    expect(s.calls.some((c) => c.args[0] === 'tag' && c.args[1] === IMG_A)).toBe(true);
  });

  it('a throwing port is a failed step, not a crash, and a host failure never retries on the box', async () => {
    const s = deploySetup({ world: { containers: [PREV] } });
    s.deps.dockerHostExec = async () => {
      throw new Error('socket gone');
    };
    expect(errorOf(await deployIt(s))).toBe('previous_images_unreadable');
    expect(s.calls.map((c) => c.port)).toEqual(['box']);
  });
});

describe('`config --no-env-resolution` (fix 2)', () => {
  const envFile = resolvedWith({ env_file: [{ path: '/work/app/.env', required: true }] });

  it('is passed first, so an `env_file` stays a key the allowlist refuses', async () => {
    const s = deploySetup({ world: { resolved: envFile } });
    expect(errorOf(await deployIt(s))).toBe('compose_refused: compose_key_not_allowed:env_file');
    expect(s.cmds()).toEqual([CONFIG]);
    expect(s.rows).toEqual([]);
  });

  it('a CLI that answers `unknown flag` is asked again without it, and the deploy goes on', async () => {
    const s = deploySetup({ world: { oldCompose: true, resolved: OK_RESOLVED } });
    expect(await deployIt(s)).toMatchObject({ ok: true });
    expect(s.cmds().slice(0, 2)).toEqual([CONFIG, CONFIG_PLAIN]);
    expect(s.calls.slice(0, 2).map((c) => c.port)).toEqual(['box', 'box']);
  });

  it('any other `config` failure is not retried', async () => {
    const s = deploySetup({ world: { failConfig: true } });
    expect(errorOf(await deployIt(s))).toBe('compose_config_failed');
    expect(s.cmds()).toEqual([CONFIG]);
  });
});
