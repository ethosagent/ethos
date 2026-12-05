/**
 * Minimal ustar reader for `docker cp <ctr>:<file> -`. Accepts EXACTLY ONE entry, and only a
 * REGULAR file (typeflag '0' or NUL) named `expectedName`: symlinks, hardlinks, FIFOs, devices,
 * directories, PAX/GNU extension headers and anything after the single entry are refused.
 * The daemon resolves the path inside the container's rootfs, so a symlink the check planted
 * arrives as a symlink ENTRY here (refused), never as host file content.
 * Pinned by __tests__/tar.test.ts and the junit cases in docker-sandbox.it.test.ts.
 */
export type TarResult =
  | { ok: true; content: Buffer }
  | { ok: false; reason: 'not-regular' | 'too-large' | 'malformed' | 'wrong-name' | 'extra-data' };

const BLOCK = 512;

/** Upper bound on bytes worth reading for a file of at most `maxBytes`: header, padded data, end blocks. */
export function tarReadLimit(maxBytes: number): number {
  return BLOCK + Math.ceil(maxBytes / BLOCK) * BLOCK + 4 * BLOCK;
}

function cstr(buf: Buffer, start: number, len: number): string {
  const end = buf.indexOf(0, start);
  return buf.toString('latin1', start, end >= 0 && end < start + len ? end : start + len);
}

export function readSingleRegularFile(
  tar: Buffer,
  expectedName: string,
  maxBytes: number,
): TarResult {
  if (tar.length < BLOCK) return { ok: false, reason: 'malformed' };
  const h = tar.subarray(0, BLOCK);
  // checksum: sum of all header bytes with the checksum field read as spaces
  let sum = 0;
  for (let i = 0; i < BLOCK; i++) sum += i >= 148 && i < 156 ? 0x20 : (h[i] ?? 0);
  const stored = Number.parseInt(cstr(h, 148, 8).trim() || 'x', 8);
  if (!Number.isFinite(stored) || stored !== sum) return { ok: false, reason: 'malformed' };
  const type = h[156] ?? 0;
  if (type !== 0x30 && type !== 0) return { ok: false, reason: 'not-regular' };
  if (cstr(h, 345, 155) !== '') return { ok: false, reason: 'wrong-name' };
  if (cstr(h, 0, 100) !== expectedName) return { ok: false, reason: 'wrong-name' };
  if (((h[124] ?? 0) & 0x80) !== 0) return { ok: false, reason: 'too-large' }; // base-256 size
  const sizeText = cstr(h, 124, 12).trim();
  if (!/^[0-7]+$/.test(sizeText)) return { ok: false, reason: 'malformed' };
  const size = Number.parseInt(sizeText, 8);
  if (size > maxBytes) return { ok: false, reason: 'too-large' };
  const padded = Math.ceil(size / BLOCK) * BLOCK;
  if (tar.length < BLOCK + padded) return { ok: false, reason: 'malformed' };
  for (let i = BLOCK + size; i < tar.length; i++) {
    if (tar[i] !== 0) return { ok: false, reason: 'extra-data' };
  }
  return { ok: true, content: Buffer.from(tar.subarray(BLOCK, BLOCK + size)) };
}
