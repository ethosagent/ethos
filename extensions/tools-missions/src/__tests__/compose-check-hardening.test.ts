// Security review M1 + M2: a `local` deploy runs on the HOST daemon, so compose-check refuses bind
// mounts there (host paths, not the box's), forces cap_drop/no-new-privileges/pids/memory on every
// service and refuses a stack with more egress than the mission's box. Enforcer: `checkResolvedCompose`
// (compose-check.ts) and its `ResolvedCheckEnv.allowBind` / `egressBlocked` options.
import { describe, expect, it } from 'vitest';
import { checkResolvedCompose, HARDENING } from '../compose-check';
import { LOOP_PORT, PORT, PROJECT, ROOT, resolvedWith } from './deploy-fixtures';

const base = { project: PROJECT, port: PORT, root: ROOT };
type Over = Partial<Parameters<typeof checkResolvedCompose>[1]>;
const rule = (doc: unknown, over: Over = {}): string | null => {
  const r = checkResolvedCompose(doc, { ...base, ...over });
  return r.ok ? null : r.rule;
};
const bind = (source: string, extra: Record<string, unknown> = {}) => ({
  type: 'bind',
  source,
  target: '/x',
  read_only: true,
  bind: { create_host_path: true },
  ...extra,
});
const namedVol = { type: 'volume', source: 'db', target: '/var/lib/db', volume: {} };
const DB = { volumes: { db: { name: `${PROJECT}_db` } } };
const NET = (internal?: boolean) => ({
  networks: {
    default: {
      name: `${PROJECT}_default`,
      ipam: {},
      ...(internal !== undefined ? { internal } : {}),
    },
  },
});

describe('M1: no bind mount on the host daemon', () => {
  it('refuses every bind when allowBind is false, even a read-only one under the root', () => {
    for (const v of [bind(`${ROOT}/data`), bind(`${ROOT}/data`, { read_only: false })]) {
      expect(rule(resolvedWith({ volumes: [v] }), { allowBind: false })).toBe(
        'bind_mount_not_allowed',
      );
    }
    expect(rule(resolvedWith({ volumes: [bind('/etc')] }), { allowBind: false })).toBe(
      'bind_mount_not_allowed',
    );
  });

  it('refuses a short-form host-path volume string too', () => {
    expect(rule(resolvedWith({ volumes: ['./data:/data'] }), { allowBind: false })).toBe(
      'bind_mount_not_allowed',
    );
    expect(rule(resolvedWith({ volumes: [`${ROOT}/data:/data:ro`] }), { allowBind: false })).toBe(
      'bind_mount_not_allowed',
    );
  });

  it('still allows a declared named volume', () => {
    expect(rule(resolvedWith({ volumes: [namedVol] }, DB), { allowBind: false })).toBeNull();
  });

  it('keeps accepting a read-only bind under the root when allowBind is unset', () => {
    expect(rule(resolvedWith({ volumes: [bind(`${ROOT}/data`)] }))).toBeNull();
  });
});

describe('M2: every service is hardened', () => {
  const hardened = (doc: unknown) => {
    const r = checkResolvedCompose(doc, base);
    if (!r.ok) throw new Error(r.rule);
    return r.doc as { services: Record<string, Record<string, unknown>> };
  };

  it('injects cap_drop ALL, no-new-privileges, pids_limit and mem_limit into every service', () => {
    const doc = resolvedWith({ ports: [LOOP_PORT] });
    (doc.services as Record<string, unknown>).db = { image: 'postgres:16' };
    const out = hardened(doc);
    for (const s of Object.values(out.services)) {
      expect(s).toMatchObject({
        cap_drop: ['ALL'],
        security_opt: ['no-new-privileges:true'],
        pids_limit: HARDENING.pids_limit,
        mem_limit: HARDENING.mem_limit,
      });
    }
  });

  it('is idempotent: a stored, already hardened config comes out byte-identical', () => {
    const once = hardened(resolvedWith());
    expect(JSON.stringify(hardened(once))).toBe(JSON.stringify(once));
  });

  it('keeps a lower pids_limit / mem_limit the file set', () => {
    const out = hardened(resolvedWith({ pids_limit: 64, mem_limit: 1024 * 1024 }));
    expect(out.services.web).toMatchObject({ pids_limit: 64, mem_limit: 1024 * 1024 });
  });

  it.each([
    ['cap_drop short of ALL', { cap_drop: ['NET_RAW'] }],
    ['security_opt seccomp off', { security_opt: ['seccomp:unconfined'] }],
    [
      'security_opt extra word',
      { security_opt: ['no-new-privileges:true', 'apparmor:unconfined'] },
    ],
    ['unlimited pids', { pids_limit: -1 }],
    ['pids above the ceiling', { pids_limit: HARDENING.pids_limit + 1 }],
    ['unlimited memory', { mem_limit: 0 }],
    ['memory above the ceiling', { mem_limit: HARDENING.mem_limit + 1 }],
    ['a non-number pids', { pids_limit: 'lots' }],
  ])('refuses a conflicting value: %s', (_n, svc) => {
    expect(rule(resolvedWith(svc))).toBe('hardening_conflict');
  });

  it('still refuses cap_add (not on the allowlist)', () => {
    expect(rule(resolvedWith({ cap_add: ['SYS_ADMIN'] }))).toBe('compose_key_not_allowed:cap_add');
  });
});

describe('M2: a deploy never has more egress than the mission box', () => {
  it('refuses a non-internal network when the box egress is blocked', () => {
    expect(rule(resolvedWith(), { egressBlocked: true })).toBe('deploy_egress_exceeds_box');
    expect(rule(resolvedWith({}, NET(false)), { egressBlocked: true })).toBe(
      'deploy_egress_exceeds_box',
    );
  });

  it('accepts an internal default network when the box egress is blocked', () => {
    expect(rule(resolvedWith({}, NET(true)), { egressBlocked: true })).toBeNull();
  });

  it('does not ask for an internal network when the box has egress', () => {
    expect(rule(resolvedWith(), { egressBlocked: false })).toBeNull();
    expect(rule(resolvedWith({}, NET(true)), { egressBlocked: false })).toBeNull();
  });

  it('refuses a non-boolean `internal`', () => {
    expect(
      rule(
        resolvedWith({}, { networks: { default: { ...NET().networks.default, internal: 'yes' } } }),
      ),
    ).toBe('network_not_default');
  });
});
