import type { SandboxCapabilities } from '@ethosagent/types';
import { describe, expect, it } from 'vitest';
import { denyBeyondFloor, egressPlan, isCidr, METADATA_DENY } from '../egress';

type Flag = SandboxCapabilities['egress'];
const caps = (egress: Flag) => ({ egress });

describe('egressPlan — plan 07 D15 truth table', () => {
  // Row 1: no `safety.network` block → block (docker parity: `none`).
  it.each<Flag>(['onoff', 'cidr', 'domain', 'cidr+domain'])(
    'row 1: no network block → block on %s',
    (flag) => {
      const plan = egressPlan(undefined, caps(flag));
      expect(plan.mode).toBe('block');
      expect(plan.honoured).toBe(true);
    },
  );

  it('row 2: allow: [] → block', () => {
    expect(egressPlan({ allow: [] }, caps('cidr+domain'))).toMatchObject({
      mode: 'block',
      honoured: true,
    });
  });

  it.each<Flag>(['cidr', 'cidr+domain'])("row 3: allow: ['*'] → open on %s", (flag) => {
    expect(egressPlan({ allow: ['*'] }, caps(flag))).toMatchObject({
      mode: 'open',
      honoured: true,
    });
  });

  // The egressPlan honesty fix (plan 08 Wave 3): an open box keeps the metadata floor only
  // through a CIDR deny, which an `onoff` or `domain` provider cannot express.
  it.each<Flag>(['onoff', 'domain'])(
    "row 3b: allow: ['*'] on %s → block, not honoured (cannot deny the metadata floor)",
    (flag) => {
      const plan = egressPlan({ allow: ['*'] }, caps(flag));
      expect(plan).toMatchObject({ mode: 'block', honoured: false });
      expect(plan.reason).toMatch(/cannot deny the cloud metadata floor/);
      expect(plan.deny).toEqual(expect.arrayContaining([...METADATA_DENY]));
    },
  );

  it.each<Flag>(['domain', 'cidr+domain'])('row 4: host allowlist on %s → allowHosts', (flag) => {
    const plan = egressPlan({ allow: ['github.com', '*.npmjs.org'] }, caps(flag));
    expect(plan).toMatchObject({ mode: 'allowHosts', honoured: true });
    expect(plan.hosts).toEqual(['github.com', '*.npmjs.org']);
  });

  it('row 5: host allowlist on a CIDR-only provider → block, not honoured', () => {
    const plan = egressPlan({ allow: ['github.com'] }, caps('cidr'));
    expect(plan.mode).toBe('block');
    expect(plan.honoured).toBe(false);
    expect(plan.reason).toMatch(/hostname/);
  });

  it('row 6: host allowlist on an on/off provider → block, not honoured', () => {
    expect(egressPlan({ allow: ['github.com'] }, caps('onoff'))).toMatchObject({
      mode: 'block',
      honoured: false,
    });
  });

  it('row 7: block without allow → open on a CIDR-capable provider', () => {
    expect(egressPlan({}, caps('cidr'))).toMatchObject({ mode: 'open', honoured: true });
    expect(egressPlan({}, caps('onoff'))).toMatchObject({ mode: 'block', honoured: false });
  });

  it('row 8: open base + hostname deny on a cidr+domain provider → open with the deny', () => {
    const plan = egressPlan({ deny: ['evil.example'] }, caps('cidr+domain'));
    expect(plan).toMatchObject({ mode: 'open', honoured: true });
    expect(plan.deny).toContain('evil.example');
    // A `domain`-only provider can deny the host but not the CIDR floor: fails closed.
    expect(egressPlan({ deny: ['evil.example'] }, caps('domain'))).toMatchObject({
      mode: 'block',
      honoured: false,
    });
  });

  it.each<Flag>(['cidr', 'onoff'])(
    'row 9: open base + hostname deny on %s → block, not honoured',
    (flag) => {
      expect(egressPlan({ deny: ['evil.example'] }, caps(flag))).toMatchObject({
        mode: 'block',
        honoured: false,
      });
    },
  );

  it('row 10: open base + CIDR deny on a CIDR provider → open with the deny', () => {
    const plan = egressPlan({ deny: ['10.0.0.0/8'] }, caps('cidr'));
    expect(plan).toMatchObject({ mode: 'open', honoured: true });
    expect(plan.deny).toContain('10.0.0.0/8');
  });

  it('row 11: a CIDR allowlist on a CIDR provider → allowCidrs', () => {
    const plan = egressPlan({ allow: ['140.82.112.0/20'] }, caps('cidr'));
    expect(plan).toMatchObject({ mode: 'allowCidrs', honoured: true });
    expect(plan.cidrs).toEqual(['140.82.112.0/20']);
  });

  it('row 12: a provider with no egress control cannot honour even a block', () => {
    const plan = egressPlan(undefined, caps('none'));
    expect(plan.mode).toBe('block');
    expect(plan.honoured).toBe(false);
    expect(egressPlan({ allow: ['*'] }, caps('none')).honoured).toBe(false);
  });

  it('ignores allow_private_urls: the provider network is not the host LAN', () => {
    expect(egressPlan({ allow_private_urls: true }, caps('onoff'))).toEqual(
      egressPlan({}, caps('onoff')),
    );
  });
});

describe('egressPlan — metadata floor', () => {
  it.each([
    [undefined],
    [{ allow: ['*'] }],
    [{ allow: ['github.com'] }],
    [{ deny: ['10.0.0.0/8'] }],
  ])('always denies the cloud metadata IPs (%j)', (policy) => {
    const plan = egressPlan(policy, caps('cidr+domain'));
    for (const ip of METADATA_DENY) expect(plan.deny).toContain(ip);
    for (const c of [
      '169.254.0.0/16',
      '100.100.100.200/32',
      'fd00:ec2::254/128',
      '169.254.0.23/32',
    ])
      expect(METADATA_DENY).toContain(c);
  });
});

describe('isCidr', () => {
  it.each(['10.0.0.0/8', '1.2.3.4', 'fd00:ec2::254/128', '::1'])('accepts %s', (c) =>
    expect(isCidr(c)).toBe(true),
  );
  it.each(['999.1.1.1/32', ':::', '10.0.0.0/33', '::1/129', 'github.com', '1.2.3.4/'])(
    'rejects %s',
    (c) => expect(isCidr(c)).toBe(false),
  );
});

describe('egressPlan — operator ceiling (plan 08 S9)', () => {
  it('narrows a host allowlist to the ceiling', () => {
    const plan = egressPlan({ allow: ['github.com', 'evil.example'] }, caps('domain'), [
      'github.com',
    ]);
    expect(plan).toMatchObject({ mode: 'allowHosts', hosts: ['github.com'] });
  });

  it('admits api.github.com under a *.github.com ceiling', () => {
    const plan = egressPlan({ allow: ['api.github.com'] }, caps('domain'), ['*.github.com']);
    expect(plan.hosts).toEqual(['api.github.com']);
  });

  it('a wildcard allow entry needs a wildcard ceiling: *.github.com is not admitted by github.com', () => {
    expect(egressPlan({ allow: ['*.github.com'] }, caps('domain'), ['github.com']).mode).toBe(
      'block',
    );
    expect(
      egressPlan({ allow: ['*.api.github.com'] }, caps('domain'), ['*.github.com']).hosts,
    ).toEqual(['*.api.github.com']);
  });

  it('turns an open plan into allowHosts(ceiling), never wider', () => {
    const plan = egressPlan({ allow: ['*'] }, caps('domain'), ['*.github.com', 'pypi.org']);
    expect(plan).toMatchObject({ mode: 'allowHosts', hosts: ['*.github.com', 'pypi.org'] });
  });

  it('blocks when the ceiling empties the allowlist', () => {
    const plan = egressPlan({ allow: ['evil.example'] }, caps('domain'), ['github.com']);
    expect(plan.mode).toBe('block');
    expect(plan.reason).toMatch(/ceiling/);
  });

  it('a silent personality stays block whatever the ceiling says', () => {
    expect(egressPlan(undefined, caps('domain'), ['*']).mode).toBe('block');
  });

  it('an open plan under a ceiling on a CIDR-only provider fails safe', () => {
    expect(egressPlan({}, caps('cidr'), ['github.com'])).toMatchObject({
      mode: 'block',
      honoured: false,
    });
  });
});

describe('egressPlan — docker parity (resolveNetworkMode expectations, no import)', () => {
  // execution-docker resolveNetworkMode: no block → none; allow present → none; block, no allow → bridge.
  it('no network block → block (docker: none)', () => {
    expect(egressPlan(undefined, caps('onoff')).mode).toBe('block');
  });
  it('allow present → never open on an on/off provider (docker: none)', () => {
    expect(egressPlan({ allow: ['github.com'] }, caps('onoff')).mode).toBe('block');
  });
  it('block without allow → open (docker: bridge) where the floor can be denied', () => {
    expect(egressPlan({ deny: [] }, caps('cidr')).mode).toBe('open');
    // Docker always denies the floor itself; an `onoff` provider cannot, so it fails closed.
    expect(egressPlan({ deny: [] }, caps('onoff')).mode).toBe('block');
  });
});

// On a provider whose allow rules take precedence over its deny rules, an allow entry that
// overlaps the metadata floor would reopen cloud metadata. `egressPlan` refuses such a plan (block-all,
// `honoured: false`) whichever side the entry came from. The provider-independent kit case
// `egress-floor-never-allowed` (src/conformance.ts) re-runs this on every provider's flag.
describe('egressPlan — an allow entry overlapping the metadata floor (plan 08 Wave 1 fix)', () => {
  const overlapping = [
    '169.254.0.0/16',
    '169.254.169.254',
    '0.0.0.0/0',
    '::/0',
    '100.64.0.0/10', // contains Alibaba's 100.100.100.200
    '::ffff:169.254.169.254',
    '64:ff9b::169.254.169.254',
    'fd00:ec2::/32',
  ];

  it.each(overlapping)('refuses a personality allow of %s', (cidr) => {
    const plan = egressPlan({ allow: ['github.com', cidr] }, caps('cidr+domain'));
    expect(plan).toMatchObject({ mode: 'block', honoured: false });
    expect(plan.reason).toMatch(/metadata/);
    expect(plan.cidrs).toBeUndefined();
    for (const ip of METADATA_DENY) expect(plan.deny).toContain(ip);
  });

  it.each(overlapping)('refuses an operator ceiling entry of %s on an open personality', (cidr) => {
    const plan = egressPlan({ allow: ['*'] }, caps('cidr+domain'), ['github.com', cidr]);
    expect(plan).toMatchObject({ mode: 'block', honoured: false });
  });

  it('refuses a metadata hostname in the allowlist (it resolves into the floor)', () => {
    const plan = egressPlan({ allow: ['metadata.google.internal'] }, caps('domain'));
    expect(plan).toMatchObject({ mode: 'block', honoured: false });
  });

  it.each(['10.0.0.0/8', '100.0.0.0/10', '169.255.0.0/16', '2001:db8::/32', '140.82.112.0/20'])(
    'keeps a CIDR that does not touch the floor (%s)',
    (cidr) => {
      const plan = egressPlan({ allow: [cidr] }, caps('cidr'));
      expect(plan).toMatchObject({ mode: 'allowCidrs', honoured: true, cidrs: [cidr] });
    },
  );

  // The overlap function's own cases (both nesting directions, every IPv6 spelling) live with
  // it: packages/safety/network/src/__tests__/cloud-metadata.test.ts ("cidrOverlapsMetadata").
});

describe('egressPlan: egressDeny (sandbox closeout, rule E1)', () => {
  const denyCidr = { egress: 'cidr+domain', egressDeny: 'cidr' } as const;

  it('a hostname deny on egressDeny cidr → block, not honoured, the reason names the hostname', () => {
    const plan = egressPlan({ deny: ['evil.example'] }, denyCidr);
    expect(plan).toMatchObject({ mode: 'block', honoured: false });
    expect(plan.reason).toMatch(/evil\.example/);
  });

  it('the same deny without egressDeny reads as egress → open, honoured', () => {
    expect(egressPlan({ allow: ['*'], deny: ['evil.example'] }, caps('cidr+domain'))).toMatchObject(
      { mode: 'open', honoured: true },
    );
    expect(egressPlan({ deny: ['evil.example'] }, caps('cidr+domain'))).toMatchObject({
      mode: 'open',
      honoured: true,
    });
  });

  it('an open plan with a hostname deny on egressDeny cidr is refused', () => {
    const plan = egressPlan({ allow: ['*'], deny: ['evil.example'] }, denyCidr);
    expect(plan).toMatchObject({ mode: 'block', honoured: false });
    expect(plan.reason).toMatch(/evil\.example/);
  });

  it('an open plan with only CIDR denies on egressDeny cidr stays open', () => {
    expect(egressPlan({ allow: ['*'], deny: ['10.0.0.0/8'] }, denyCidr)).toMatchObject({
      mode: 'open',
      honoured: true,
    });
  });

  it('an allowlist with a CIDR deny on egressDeny none is refused', () => {
    const plan = egressPlan(
      { allow: ['example.org'], deny: ['10.0.0.0/8'] },
      { egress: 'cidr+domain', egressDeny: 'none' },
    );
    expect(plan).toMatchObject({ mode: 'block', honoured: false });
    expect(plan.reason).toMatch(/10\.0\.0\.0\/8/);
  });

  it('(b′) an allowlist with a disjoint hostname deny on egressDeny cidr is honoured, the deny is the floor only', () => {
    const plan = egressPlan({ allow: ['github.com'], deny: ['evil.example'] }, denyCidr);
    expect(plan).toMatchObject({ mode: 'allowHosts', honoured: true });
    expect(plan.deny).not.toContain('evil.example');
    expect(plan.deny).toEqual([...METADATA_DENY]);
  });

  it('(b′) a hostname deny inside a wildcard allow is refused, naming the entry', () => {
    const plan = egressPlan({ allow: ['*.github.com'], deny: ['gist.github.com'] }, denyCidr);
    expect(plan).toMatchObject({ mode: 'block', honoured: false });
    expect(plan.reason).toMatch(/gist\.github\.com/);
  });

  it('(b′) a wildcard hostname deny that covers an allowed host is refused', () => {
    const plan = egressPlan({ allow: ['api.github.com'], deny: ['*.github.com'] }, denyCidr);
    expect(plan).toMatchObject({ mode: 'block', honoured: false });
  });

  it('(b′) an allowlist with a CIDR entry keeps every hostname deny a refusal', () => {
    const plan = egressPlan(
      { allow: ['github.com', '140.82.112.0/20'], deny: ['evil.example'] },
      denyCidr,
    );
    expect(plan).toMatchObject({ mode: 'block', honoured: false });
    expect(plan.reason).toMatch(/evil\.example/);
  });

  it('an allowlist whose deny entries the provider can express is honoured', () => {
    expect(egressPlan({ allow: ['example.org'], deny: ['10.0.0.0/8'] }, denyCidr)).toMatchObject({
      mode: 'allowHosts',
      honoured: true,
    });
  });

  it('egressDeny none refuses an open plan (the metadata floor cannot be denied)', () => {
    expect(
      egressPlan({ allow: ['*'] }, { egress: 'cidr+domain', egressDeny: 'none' }),
    ).toMatchObject({ mode: 'block', honoured: false });
  });
});

describe('denyBeyondFloor', () => {
  const plan = (deny?: string[]) => ({ mode: 'allowCidrs' as const, honoured: true, deny });

  it('is undefined for no deny, or for the metadata floor only', () => {
    expect(denyBeyondFloor(plan())).toBeUndefined();
    expect(denyBeyondFloor(plan([...METADATA_DENY]))).toBeUndefined();
  });

  it('names the first entry beyond the floor', () => {
    expect(denyBeyondFloor(plan([...METADATA_DENY, '10.1.0.0/16', 'x.com']))).toBe('10.1.0.0/16');
  });
});
