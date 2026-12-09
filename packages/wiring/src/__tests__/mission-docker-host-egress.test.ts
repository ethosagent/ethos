// Security review M2: a deploy never has more egress than the mission's box. `boxEgressBlockedOf`
// (mission-docker-host.ts) derives the box's egress from the SAME `egressPlan` the sandbox backend
// applies (personality `safety.network`, the provider's capabilities, the operator ceiling) and
// answers `true` unless the plan is `open`; `bindLocalDeployPorts` puts it on `workspaceOf`.
import { chmodSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { bindLocalDeployPorts, boxEgressBlockedOf } from '../mission-docker-host';

const boxes = (egress: string | null) => ({
  managerFor: async () =>
    egress === null ? null : ({ capabilities: { egress }, exec: async () => ({}) } as never),
});
const personality = (network?: { allow?: string[]; deny?: string[] }) => ({
  get: (id: string) => (id === 'p1' ? ({ id, safety: { network } } as never) : undefined),
});
const blocked = (o: {
  egress?: string | null;
  net?: { allow?: string[]; deny?: string[] };
  pid?: string | undefined;
  ceiling?: string[];
  throws?: boolean;
}) =>
  boxEgressBlockedOf({
    boxes: boxes(o.egress === undefined ? 'cidr+domain' : o.egress),
    personalityIdOf: async () => {
      if (o.throws) throw new Error('store gone');
      return 'pid' in o ? o.pid : 'p1';
    },
    personalities: personality(o.net),
    ...(o.ceiling !== undefined ? { ceiling: o.ceiling } : {}),
  })('m1');

describe('boxEgressBlockedOf', () => {
  it('a personality with no network policy gets a blocked box', async () => {
    expect(await blocked({})).toBe(true);
  });

  it('an empty allowlist is blocked', async () => {
    expect(await blocked({ net: { allow: [] } })).toBe(true);
  });

  it('an open policy is the only one that lets a deploy keep the default network', async () => {
    expect(await blocked({ net: { allow: ['*'] } })).toBe(false);
  });

  it('an allowlisted box is narrower than the default network, so the deploy stays internal', async () => {
    expect(await blocked({ net: { allow: ['github.com'] } })).toBe(true);
  });

  it('a provider with no egress control is blocked (the plan refuses)', async () => {
    expect(await blocked({ egress: 'none', net: { allow: ['*'] } })).toBe(true);
  });

  it('fails closed: no box, no personality, a lookup that throws', async () => {
    expect(await blocked({ egress: null, net: { allow: ['*'] } })).toBe(true);
    expect(await blocked({ pid: undefined, net: { allow: ['*'] } })).toBe(true);
    expect(await blocked({ throws: true, net: { allow: ['*'] } })).toBe(true);
  });
});

describe('bindLocalDeployPorts: workspaceOf carries the box egress', () => {
  let dir = '';
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'ethos-egress-'));
  });
  afterEach(() => {
    chmodSync(join(dir, 'cfg'), 0o700);
    rmSync(dir, { recursive: true, force: true });
  });
  const bind = (egressBlockedOf?: (missionId: string) => Promise<boolean>) =>
    bindLocalDeployPorts({
      provider: 'sandbox-docker',
      boxes: { managerFor: async () => null },
      configDir: join(dir, 'cfg'),
      pathEnv: '/usr/bin:/bin',
      which: () => '/usr/bin/docker',
      ...(egressBlockedOf ? { egressBlockedOf } : {}),
    });
  const ws = (b: ReturnType<typeof bind>) => b?.workspaceOf({ missionId: 'm1', goalId: 'g1' });

  it('is blocked when no egress source is given', async () => {
    expect(await ws(bind())).toMatchObject({ root: '/workspace/repo', egressBlocked: true });
  });

  it('is what the egress source says', async () => {
    expect(await ws(bind(async () => false))).toMatchObject({ egressBlocked: false });
    expect(await ws(bind(async () => true))).toMatchObject({ egressBlocked: true });
  });

  it('is blocked when the egress source throws', async () => {
    const throwing = async () => {
      throw new Error('x');
    };
    expect(await ws(bind(throwing))).toMatchObject({ egressBlocked: true });
  });
});

describe('boxEgressBlockedOf: an owner-open mission box (G-MSN-WSNET)', () => {
  const ownerOpen = (o: {
    open: boolean | 'throws';
    provider?: string;
    pid?: string | undefined;
  }) =>
    boxEgressBlockedOf({
      boxes: {
        managerFor: async () =>
          ({ capabilities: { provider: o.provider ?? 'docker', egress: 'onoff' } }) as never,
      },
      personalityIdOf: async () => ('pid' in o ? o.pid : 'p1'),
      personalities: personality(undefined),
      ownerOpenOf: async () => {
        if (o.open === 'throws') throw new Error('charter store gone');
        return o.open;
      },
    })('m1');

  it('reports an open box (not blocked) whatever the personality policy says', async () => {
    expect(await ownerOpen({ open: true })).toBe(false);
    expect(await ownerOpen({ open: true, pid: undefined })).toBe(false);
  });

  it('a mission that opted out (none) keeps the personality plan: blocked', async () => {
    expect(await ownerOpen({ open: false })).toBe(true);
  });

  it('only a docker box can be opened: another provider stays on the plan', async () => {
    expect(await ownerOpen({ open: true, provider: 'e2b' })).toBe(true);
  });

  it('fails closed when the charter cannot be read', async () => {
    expect(await ownerOpen({ open: 'throws' })).toBe(true);
  });
});
