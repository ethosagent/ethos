import { describe, expect, it } from 'vitest';
import { readSingleRegularFile, tarReadLimit } from '../tar';

function header(name: string, size: number, type = '0'): Buffer {
  const h = Buffer.alloc(512);
  h.write(name, 0, 'latin1');
  h.write('0000644\0', 100, 'latin1');
  h.write('0000000\0', 108, 'latin1');
  h.write('0000000\0', 116, 'latin1');
  h.write(`${size.toString(8).padStart(11, '0')}\0`, 124, 'latin1');
  h.write('00000000000\0', 136, 'latin1');
  h.write('        ', 148, 'latin1');
  h.write(type, 156, 'latin1');
  h.write('ustar\0', 257, 'latin1');
  h.write('00', 263, 'latin1');
  let sum = 0;
  for (const b of h) sum += b;
  h.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148, 'latin1');
  return h;
}

function tar(name: string, body: string, type = '0'): Buffer {
  const data = Buffer.from(body);
  const pad = Buffer.alloc(Math.ceil(data.length / 512) * 512);
  data.copy(pad);
  return Buffer.concat([header(name, data.length, type), pad, Buffer.alloc(1024)]);
}

describe('readSingleRegularFile', () => {
  it('reads one regular file', () => {
    const r = readSingleRegularFile(tar('junit.xml', '<x/>'), 'junit.xml', 1024);
    expect(r).toEqual({ ok: true, content: Buffer.from('<x/>') });
  });

  it('accepts typeflag NUL as regular', () => {
    const t = tar('junit.xml', 'a');
    t[156] = 0;
    let sum = 0;
    for (let i = 0; i < 512; i++) sum += i >= 148 && i < 156 ? 32 : (t[i] ?? 0);
    t.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148, 'latin1');
    expect(readSingleRegularFile(t, 'junit.xml', 1024).ok).toBe(true);
  });

  it.each([
    ['symlink', '2'],
    ['hardlink', '1'],
    ['fifo', '6'],
    ['directory', '5'],
    ['char device', '3'],
    ['pax header', 'x'],
    ['gnu long name', 'L'],
  ])('refuses a %s entry', (_n, type) => {
    expect(readSingleRegularFile(tar('junit.xml', '', type), 'junit.xml', 1024)).toEqual({
      ok: false,
      reason: 'not-regular',
    });
  });

  it('refuses a wrong name, an oversize file and a second entry', () => {
    expect(readSingleRegularFile(tar('other', 'a'), 'junit.xml', 1024)).toMatchObject({
      reason: 'wrong-name',
    });
    expect(readSingleRegularFile(tar('junit.xml', 'a'.repeat(100)), 'junit.xml', 99)).toMatchObject(
      {
        reason: 'too-large',
      },
    );
    const two = Buffer.concat([tar('junit.xml', 'a').subarray(0, 1024), tar('x', 'b')]);
    expect(readSingleRegularFile(two, 'junit.xml', 1024)).toMatchObject({ reason: 'extra-data' });
  });

  it('refuses a corrupt checksum, a short archive and a base-256 size', () => {
    const t = tar('junit.xml', 'abc');
    t[0] = 0x41;
    expect(readSingleRegularFile(t, 'junit.xml', 1024)).toMatchObject({ reason: 'malformed' });
    expect(readSingleRegularFile(Buffer.alloc(10), 'junit.xml', 1024)).toMatchObject({
      reason: 'malformed',
    });
    const big = tar('junit.xml', 'a');
    big[124] = 0x80;
    expect(readSingleRegularFile(big, 'junit.xml', 1024).ok).toBe(false);
  });

  it('tarReadLimit bounds header, padded data and end blocks', () => {
    expect(tarReadLimit(1024 * 1024)).toBe(512 + 1024 * 1024 + 2048);
  });
});
