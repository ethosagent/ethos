import { createHash } from 'node:crypto';

/**
 * Canonical JSON (the RFC 8785 subset Ethos needs, decisions D3):
 * object keys sorted by UTF-16 code unit, no whitespace, strings and keys
 * NFC-normalised, numbers in JS shortest round-trip form, `undefined` object
 * keys dropped.
 *
 * Mirrors the private `stableStringify` in extensions/goal-store/src/index.ts;
 * byte-equality is pinned by the golden-hash tests in
 * extensions/goal-verifier/src/__tests__/canonical.test.ts and
 * extensions/goal-store/src/__tests__/verification-store.test.ts.
 *
 * Deliberate difference: `undefined` inside an array THROWS here (JSON would
 * silently emit null, which hides a bug in a hashed payload). goal-store maps
 * it to null; no valid VerifierSpec contains one.
 *
 * Throws on NaN/Infinity, BigInt, functions, symbols and cyclic structures.
 */
export function canonicalJson(v: unknown): string {
  return encode(v, new Set());
}

function encode(v: unknown, stack: Set<object>): string {
  switch (typeof v) {
    case 'string':
      return JSON.stringify(v.normalize('NFC'));
    case 'boolean':
      return v ? 'true' : 'false';
    case 'number':
      if (!Number.isFinite(v)) throw new Error('canonicalJson: non-finite number');
      return JSON.stringify(v);
    case 'object':
      break;
    default:
      throw new Error(`canonicalJson: unsupported ${typeof v} value`);
  }
  if (v === null) return 'null';
  if (stack.has(v)) throw new Error('canonicalJson: cyclic structure');
  stack.add(v);
  try {
    if (Array.isArray(v)) {
      const items: string[] = [];
      // Index loop, not map(): map() skips holes in sparse arrays.
      for (let i = 0; i < v.length; i++) {
        const item: unknown = v[i];
        if (item === undefined) throw new Error(`canonicalJson: undefined array element at ${i}`);
        items.push(encode(item, stack));
      }
      return `[${items.join(',')}]`;
    }
    const entries = Object.entries(v as Record<string, unknown>)
      .filter(([, val]) => val !== undefined)
      .map(([k, val]) => [k.normalize('NFC'), val] as const)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([k, val]) => `${JSON.stringify(k)}:${encode(val, stack)}`).join(',')}}`;
  } finally {
    stack.delete(v);
  }
}

/** Lowercase hex SHA-256 of a UTF-8 string. */
export function sha256Hex(s: string): string {
  return createHash('sha256').update(s).digest('hex');
}
