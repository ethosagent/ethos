// IPv4 range arithmetic for providers whose egress control is an allow list only (plan 08 Wave 2:
// Daytona's `networkAllowList`, Modal's `outboundCidrAllowlist`). The port's plans carry denies
// (the cloud-metadata floor on every plan, `METADATA_DENY`), which such a provider cannot express,
// so the adapter subtracts them from the allowed ranges itself and sends what is left: the floor
// becomes a structural gap in what is allowed, not a rule that could lose to an allow. IPv4 only;
// IPv6 is outside every range this produces. Pure; pinned by `__tests__/cidr.test.ts`.

import { isCidr, METADATA_DENY } from './egress';

const FULL = 1n << 32n;
const V4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})(?:\/(\d{1,2}))?$/;

/** A half-open range `[start, end)` of IPv4 addresses. */
export interface V4Range {
  start: bigint;
  end: bigint;
}

/** The whole IPv4 space. */
export const ALL_V4: V4Range = { start: 0n, end: FULL };

/** An IPv4 address or CIDR as a range, or `null` for anything else (IPv6, a hostname, junk). */
export function parseV4(entry: string): V4Range | null {
  const m = V4.exec(entry);
  if (!m) return null;
  const octets = [m[1], m[2], m[3], m[4]].map((o) => Number(o));
  if (octets.some((o) => o > 255)) return null;
  const prefix = m[5] === undefined ? 32 : Number(m[5]);
  if (prefix > 32) return null;
  const addr = octets.reduce((n, o) => (n << 8n) | BigInt(o), 0n);
  const size = 1n << BigInt(32 - prefix);
  const start = (addr / size) * size;
  return { start, end: start + size };
}

function merge(ranges: readonly V4Range[]): V4Range[] {
  const sorted = [...ranges].sort((a, b) => (a.start < b.start ? -1 : a.start > b.start ? 1 : 0));
  const out: V4Range[] = [];
  for (const r of sorted) {
    const last = out[out.length - 1];
    if (last && r.start <= last.end) {
      if (r.end > last.end) last.end = r.end;
    } else {
      out.push({ ...r });
    }
  }
  return out;
}

/** `allow` minus `deny`, as disjoint ranges in address order. */
export function subtractV4(allow: readonly V4Range[], deny: readonly V4Range[]): V4Range[] {
  const holes = merge(deny);
  const out: V4Range[] = [];
  for (const a of merge(allow)) {
    let cursor = a.start;
    for (const h of holes) {
      if (h.end <= cursor || h.start >= a.end) continue;
      if (h.start > cursor) out.push({ start: cursor, end: h.start });
      if (h.end > cursor) cursor = h.end;
      if (cursor >= a.end) break;
    }
    if (cursor < a.end) out.push({ start: cursor, end: a.end });
  }
  return out;
}

function dotted(n: bigint): string {
  return [24n, 16n, 8n, 0n].map((s) => Number((n >> s) & 255n)).join('.');
}

/** The fewest CIDRs that cover the range exactly. */
export function v4RangeToCidrs(range: V4Range): string[] {
  const out: string[] = [];
  let lo = range.start;
  while (lo < range.end) {
    let size = lo === 0n ? FULL : lo & -lo;
    while (size > range.end - lo) size >>= 1n;
    let bits = 0;
    while (1n << BigInt(bits) < size) bits++;
    out.push(`${dotted(lo)}/${32 - bits}`);
    lo += size;
  }
  return out;
}

/** What an allow-list-only provider can send for a plan: the CIDRs, or why it cannot. */
export type V4Allowlist = { cidrs: string[] } | { refuse: string };

const OPEN_MEMO = new Map<string, V4Allowlist>();
const OPEN_MEMO_MAX = 32;

/**
 * `allow` (the whole IPv4 space by default: an `open` plan) minus the metadata floor
 * (`METADATA_DENY`, always) and every IPv4 entry of `deny`, as the fewest CIDRs. An IPv6 deny
 * entry needs no carving (no IPv6 range is allowed); a hostname (or anything not a CIDR) cannot be
 * carved out of a CIDR allow list and is refused. An empty result means nothing is allowed. The
 * `open` answer is memoised per deny list (the subtraction runs once per distinct list; at most
 * `OPEN_MEMO_MAX` lists are kept).
 */
export function openAsV4Allowlist(
  deny: readonly string[],
  allow?: readonly V4Range[],
): V4Allowlist {
  const key = allow === undefined ? deny.join(',') : undefined;
  const memo = key !== undefined ? OPEN_MEMO.get(key) : undefined;
  if (memo) return 'cidrs' in memo ? { cidrs: [...memo.cidrs] } : memo;
  const out = computeAllowlist(deny, allow ?? [ALL_V4]);
  if (key !== undefined) {
    if (OPEN_MEMO.size >= OPEN_MEMO_MAX) OPEN_MEMO.clear();
    OPEN_MEMO.set(key, 'cidrs' in out ? { cidrs: [...out.cidrs] } : out);
  }
  return out;
}

function computeAllowlist(deny: readonly string[], allow: readonly V4Range[]): V4Allowlist {
  const holes: V4Range[] = [];
  for (const d of [...METADATA_DENY, ...deny]) {
    const r = parseV4(d);
    if (r) holes.push(r);
    else if (!isCidr(d)) return { refuse: `deny entry '${d}' is a hostname, not a CIDR` };
  }
  return { cidrs: subtractV4(allow, holes).flatMap(v4RangeToCidrs) };
}
