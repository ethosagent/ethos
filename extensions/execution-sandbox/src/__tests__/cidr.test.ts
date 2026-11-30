// IPv4 range arithmetic behind the allow-list-only egress of Daytona and Modal (src/cidr.ts).
import { describe, expect, it } from 'vitest';
import { ALL_V4, parseV4, subtractV4 as subtract, v4RangeToCidrs as toCidrs } from '../cidr';

const cidrsOf = (allow: string[], deny: string[]): string[] =>
  subtract(
    allow.map((a) => parseV4(a) ?? ALL_V4),
    deny.map((d) => parseV4(d) ?? ALL_V4),
  ).flatMap(toCidrs);

describe('parseV4', () => {
  it('reads a CIDR, a bare address and aligns the network', () => {
    expect(toCidrs(parseV4('10.1.2.3/8') ?? ALL_V4)).toEqual(['10.0.0.0/8']);
    expect(toCidrs(parseV4('1.2.3.4') ?? ALL_V4)).toEqual(['1.2.3.4/32']);
    expect(toCidrs(parseV4('0.0.0.0/0') ?? ALL_V4)).toEqual(['0.0.0.0/0']);
  });

  it.each(['::1', 'fd00:ec2::254', 'github.com', '256.0.0.1', '1.2.3.4/33', '1.2.3', ''])(
    'refuses %j',
    (bad) => {
      expect(parseV4(bad)).toBeNull();
    },
  );
});

describe('subtract + toCidrs', () => {
  it('the whole space minus a /16 is the 16 CIDRs around it', () => {
    const out = cidrsOf(['0.0.0.0/0'], ['169.254.0.0/16']);
    expect(out).toHaveLength(16);
    expect(out).not.toContain('169.254.0.0/16');
    // Nothing returned overlaps the hole, and together they cover everything else.
    const hole = parseV4('169.254.0.0/16');
    for (const c of out) {
      const r = parseV4(c);
      expect(r && hole && (r.end <= hole.start || r.start >= hole.end)).toBe(true);
    }
  });

  it('a /32 hole in an allowed /24 leaves the rest of the /24', () => {
    expect(cidrsOf(['10.0.0.0/24'], ['10.0.0.5/32'])).toEqual([
      '10.0.0.0/30',
      '10.0.0.4/32',
      '10.0.0.6/31',
      '10.0.0.8/29',
      '10.0.0.16/28',
      '10.0.0.32/27',
      '10.0.0.64/26',
      '10.0.0.128/25',
    ]);
  });

  it('a hole outside the allowed range changes nothing', () => {
    expect(cidrsOf(['10.0.0.0/8'], ['169.254.0.0/16'])).toEqual(['10.0.0.0/8']);
  });

  it('a hole that covers the allowed range leaves nothing', () => {
    expect(cidrsOf(['169.254.1.0/24'], ['169.254.0.0/16'])).toEqual([]);
  });

  it('adjacent allowed ranges merge into one CIDR', () => {
    expect(cidrsOf(['10.0.0.0/25', '10.0.0.128/25'], [])).toEqual(['10.0.0.0/24']);
  });
});
