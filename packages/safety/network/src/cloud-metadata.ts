// Ch.7b — Cloud-metadata host blocklist (always-deny, non-overridable).
//
// Hostnames that target cloud-instance metadata endpoints are blocked even
// when `allow_private_urls: true` is set. These destinations are never
// legitimate for an agent to reach — same logic as the always-deny FS paths
// in Ch.5. Hostnames are matched case-insensitively after IDN normalization.

import { isIP } from 'node:net';

const CLOUD_METADATA_HOSTS: ReadonlySet<string> = new Set([
  // Link-local IPv4 metadata endpoint shared across AWS / Azure / GCP /
  // OpenStack — covered by the private-IP block too, but listing it here
  // makes the intent explicit and prevents accidental personality-level
  // override (the IP is in the always-deny block whether or not 7a fires).
  '169.254.169.254',

  // GCP metadata
  'metadata.google.internal',
  'metadata',

  // Azure metadata (instance metadata service)
  'metadata.azure.com',
  '169.254.169.254',

  // AWS alternate metadata DNS
  'metadata.aws.amazon.com',

  // AWS IPv6 metadata
  'fd00:ec2::254',

  // Alibaba Cloud
  '100.100.100.200',

  // Oracle Cloud
  '169.254.0.23',
]);

/** Link-local `169.254.0.0/16`: every cloud's metadata endpoint lives here, and nothing legitimate does. */
function isLinkLocalV4(ip: string): boolean {
  return /^169\.254\.\d{1,3}\.\d{1,3}$/.test(ip);
}

/**
 * The floor as CIDRs, for an enforcer that takes ranges (a sandbox provider's egress deny,
 * `METADATA_DENY` in extensions/execution-sandbox/src/egress.ts): link-local `169.254.0.0/16`
 * and every IP literal in the set above. Its hostnames cannot be written as a range.
 */
export const CLOUD_METADATA_CIDRS: readonly string[] = [
  '169.254.0.0/16',
  ...[...CLOUD_METADATA_HOSTS]
    .filter((h) => isIP(h) !== 0)
    .map((h) => `${h}/${isIP(h) === 4 ? 32 : 128}`),
];

/**
 * Expands an IPv6 literal to its 8 hextets, or null when it is not one. A dotted-quad tail
 * (`::ffff:1.2.3.4`) is converted to two hextets first.
 */
function expandIpv6(ip: string): number[] | null {
  let text = ip;
  const dotted = text.match(/^(.*:)(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (dotted) {
    const o = [dotted[2], dotted[3], dotted[4], dotted[5]].map(Number);
    if (o.some((n) => n > 255)) return null;
    const [a = 0, b = 0, c = 0, d = 0] = o;
    text = `${dotted[1]}${((a << 8) | b).toString(16)}:${((c << 8) | d).toString(16)}`;
  }
  const halves = text.split('::');
  if (halves.length > 2) return null;
  const head = halves[0] ? halves[0].split(':') : [];
  const tail = halves.length === 2 && halves[1] ? halves[1].split(':') : [];
  const missing = 8 - head.length - tail.length;
  if (halves.length === 1 ? missing !== 0 : missing < 1) return null;
  const groups = [...head, ...Array<string>(halves.length === 2 ? missing : 0).fill('0'), ...tail];
  if (groups.length !== 8 || !groups.every((g) => /^[0-9a-f]{1,4}$/.test(g))) return null;
  return groups.map((g) => Number.parseInt(g, 16));
}

/**
 * The IPv4 address an IPv6 literal carries: IPv4-mapped (`::ffff:a.b.c.d`, textual or hex),
 * IPv4-compatible (`::a.b.c.d`) and NAT64 (`64:ff9b::/96`). Null for any other host. Without this a
 * metadata address written as `::ffff:a9fe:a9fe` is a different string and slips the set below
 * (DSK-004). Pinned by src/__tests__/cloud-metadata.test.ts and safe-fetch.test.ts.
 */
export function embeddedIpv4(host: string): string | null {
  if (!host.includes(':')) return null;
  const g = expandIpv6(host);
  if (!g) return null;
  const [g0, g1, g2, g3, g4, g5, g6, g7] = g as [
    number,
    number,
    number,
    number,
    number,
    number,
    number,
    number,
  ];
  const zeros = (n: number): boolean => g.slice(0, n).every((x) => x === 0);
  const mapped = zeros(5) && g5 === 0xffff;
  const compat = zeros(6) && (g6 !== 0 || g7 > 1);
  const nat64 = g0 === 0x64 && g1 === 0xff9b && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0;
  if (!mapped && !compat && !nat64) return null;
  return `${g6 >> 8}.${g6 & 0xff}.${g7 >> 8}.${g7 & 0xff}`;
}

/** Eight hextets as one 128-bit integer. */
function bitsOf(hextets: readonly number[]): bigint {
  return hextets.reduce((n, g) => (n << 16n) | BigInt(g), 0n);
}

/** A CIDR or bare IP as a 128-bit range (IPv4 in the IPv4-mapped block), or null when unparsable. */
function rangeOf(entry: string): { bits: bigint; prefix: number } | null {
  const [addr = '', p, extra] = entry.split('/');
  const family = isIP(addr);
  if (family === 0 || extra !== undefined) return null;
  const width = family === 4 ? 32 : 128;
  const prefix = p === undefined ? width : Number(p);
  if (!/^\d{1,3}$/.test(p ?? '0') || prefix > width) return null;
  const hextets = expandIpv6(family === 4 ? `::ffff:${addr}` : addr.toLowerCase());
  if (!hextets) return null;
  return { bits: bitsOf(hextets), prefix: (family === 4 ? 96 : 0) + prefix };
}

/**
 * The floor (`CLOUD_METADATA_CIDRS`) in 128-bit space. Each IPv4 range appears three times, as
 * the IPv6 forms `embeddedIpv4` reads back: IPv4-mapped (`::ffff:0:0/96`), IPv4-compatible
 * (`::/96`) and NAT64 (`64:ff9b::/96`).
 */
const FLOOR_RANGES = CLOUD_METADATA_CIDRS.flatMap((c) => {
  const r = rangeOf(c);
  if (!r) return [];
  if (isIP(c.split('/')[0] ?? '') !== 4) return [r];
  const low = r.bits & 0xffffffffn;
  return [r, { bits: low, prefix: r.prefix }, { bits: (0x64ff9bn << 96n) | low, prefix: r.prefix }];
});

/**
 * Whether a CIDR (or bare IP) shares any address with the cloud-metadata floor, in either
 * nesting direction (`0.0.0.0/0` contains it; `169.254.7.0/24` is inside it), across the IPv4
 * and IPv6 spellings of each floor address. An entry that does not parse answers `true`: an
 * enforcer asking this must not open what it cannot read. Used by the sandbox egress plan
 * (`floorBreach`, extensions/execution-sandbox/src/egress.ts). Pinned by
 * src/__tests__/cloud-metadata.test.ts ("cidrOverlapsMetadata").
 */
export function cidrOverlapsMetadata(cidr: string): boolean {
  const a = rangeOf(cidr);
  if (!a) return true;
  return FLOOR_RANGES.some((b) => {
    const shift = BigInt(128 - Math.min(a.prefix, b.prefix));
    return a.bits >> shift === b.bits >> shift;
  });
}

export function isCloudMetadataHost(hostname: string): boolean {
  const normalized = hostname
    .toLowerCase()
    .replace(/^\[|\]$/g, '')
    .replace(/\.$/, '');
  if (CLOUD_METADATA_HOSTS.has(normalized)) return true;
  if (isLinkLocalV4(normalized)) return true;
  const v4 = embeddedIpv4(normalized);
  return v4 !== null && (CLOUD_METADATA_HOSTS.has(v4) || isLinkLocalV4(v4));
}
