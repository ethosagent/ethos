// Security review M1 + M2 through the whole `deploy` tool: `up` runs on the host daemon, so the
// checked config it receives has no bind mount, carries the injected hardening and, when the
// mission box has no egress, an internal network. Enforcers: `checkDoc` (deploy-local.ts) over
// `checkResolvedCompose` (compose-check.ts; the rules are pinned by compose-check-hardening.test.ts).
import { describe, expect, it } from 'vitest';
import { ctx, deploySetup, LOCAL_ARGS, PROJECT, ROOT, resolvedWith } from './deploy-fixtures';

const errorOf = (r: { ok: boolean; error?: string }): string => (r.ok ? '' : (r.error ?? ''));
const deployIt = (s: ReturnType<typeof deploySetup>) =>
  s.deploy.execute(LOCAL_ARGS as never, ctx());
const bind = (source: string) => ({
  type: 'bind',
  source,
  target: '/data',
  read_only: true,
  bind: { create_host_path: true },
});
const NET = (internal: boolean) => ({
  networks: { default: { name: `${PROJECT}_default`, ipam: {}, internal } },
});

describe('M1: a bind mount never reaches the host daemon', () => {
  it.each([
    ['a read-only bind under the workspace root', bind(`${ROOT}/data`)],
    ['the same bind through a symlink the box resolves to the root', bind(`${ROOT}/link`)],
    ['a bind outside the root', bind('/etc')],
  ])('refuses %s with nothing recorded and `up` never run', async (_n, volume) => {
    const s = deploySetup({ world: { resolved: resolvedWith({ volumes: [volume] }) } });
    expect(errorOf(await deployIt(s))).toBe('compose_refused: bind_mount_not_allowed');
    expect(s.rows).toEqual([]);
    expect(s.cmds().some((c) => c.includes(' up '))).toBe(false);
  });

  it('allows a declared named volume', async () => {
    const volume = { type: 'volume', source: 'db', target: '/var/lib/db', volume: {} };
    const resolved = resolvedWith(
      { volumes: [volume] },
      { volumes: { db: { name: `${PROJECT}_db` } } },
    );
    expect(await deployIt(deploySetup({ world: { resolved } }))).toMatchObject({ ok: true });
  });
});

describe('M2: hardening and egress', () => {
  it('hands `up` a config with cap_drop, no-new-privileges, pids_limit and mem_limit on every service', async () => {
    const s = deploySetup({ world: { resolved: resolvedWith() } });
    expect(await deployIt(s)).toMatchObject({ ok: true });
    const up = s.calls.find((c) => c.args[9] === 'up');
    const web = (JSON.parse(up?.stdin ?? '{}') as { services: Record<string, unknown> }).services
      .web;
    expect(web).toMatchObject({
      cap_drop: ['ALL'],
      security_opt: ['no-new-privileges:true'],
      pids_limit: expect.any(Number),
      mem_limit: expect.any(Number),
    });
  });

  it('refuses a service that turns the hardening off', async () => {
    const resolved = resolvedWith({ security_opt: ['seccomp:unconfined'] });
    const s = deploySetup({ world: { resolved } });
    expect(errorOf(await deployIt(s))).toBe('compose_refused: hardening_conflict');
    expect(s.rows).toEqual([]);
  });

  it('refuses a default network when the mission box has no egress', async () => {
    const s = deploySetup({ ws: { egressBlocked: true }, world: { resolved: resolvedWith() } });
    expect(errorOf(await deployIt(s))).toBe('compose_refused: deploy_egress_exceeds_box');
    expect(s.rows).toEqual([]);
  });

  it('accepts an internal network when the mission box has no egress', async () => {
    const resolved = resolvedWith({}, NET(true));
    const s = deploySetup({ ws: { egressBlocked: true }, world: { resolved } });
    expect(await deployIt(s)).toMatchObject({ ok: true });
  });

  it('a workspace that does not say is treated as having no egress (fail closed)', async () => {
    const s = deploySetup({ world: { resolved: resolvedWith() } });
    s.deps.workspaceOf = () => ({ root: ROOT, key: 'goal:g1' });
    expect(errorOf(await deployIt(s))).toBe('compose_refused: deploy_egress_exceeds_box');
  });
});
