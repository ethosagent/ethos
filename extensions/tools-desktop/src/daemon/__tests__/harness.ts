import { createHash } from 'node:crypto';
import type { DaemonFs, FsStat, Run, RunResult } from '../types';

export interface Call {
  binary: string;
  argv: readonly string[];
  input?: Uint8Array;
}

/** Smallest byte string `readPngSize` accepts: signature + IHDR with width/height + salt. */
export function fakePng(width: number, height: number, salt = ''): Buffer {
  const head = Buffer.alloc(24);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(head, 0);
  head.writeUInt32BE(13, 8);
  head.write('IHDR', 12, 'ascii');
  head.writeUInt32BE(width, 16);
  head.writeUInt32BE(height, 20);
  return Buffer.concat([head, Buffer.from(salt)]);
}

export function sha256(b: Uint8Array): string {
  return createHash('sha256').update(b).digest('hex');
}

function enoent(path: string): Error {
  return Object.assign(new Error(`ENOENT: ${path}`), { code: 'ENOENT' });
}

export interface MemFsEntry {
  kind: 'file' | 'symlink' | 'dir';
  data?: Buffer;
}

export function memFs(): DaemonFs & { entries: Map<string, MemFsEntry> } {
  const entries = new Map<string, MemFsEntry>();
  const stat = (path: string): FsStat => {
    const e = entries.get(path);
    if (!e) throw enoent(path);
    return {
      size: e.data?.length ?? 0,
      isFile: () => e.kind === 'file',
      isSymbolicLink: () => e.kind === 'symlink',
      isDirectory: () => e.kind === 'dir',
    };
  };
  return {
    entries,
    async lstat(path) {
      return stat(path);
    },
    async read(path, offset, length) {
      const e = entries.get(path);
      if (!e?.data) throw enoent(path);
      return e.data.subarray(offset, offset + length);
    },
    async readFile(path) {
      const e = entries.get(path);
      if (!e?.data) throw enoent(path);
      return e.data;
    },
    async writeFile(path, data, opts) {
      const prev = opts?.append ? (entries.get(path)?.data ?? Buffer.alloc(0)) : Buffer.alloc(0);
      entries.set(path, { kind: 'file', data: Buffer.concat([prev, data]) });
    },
    async unlink(path) {
      if (!entries.delete(path)) throw enoent(path);
    },
    async mkdir(path) {
      entries.set(path, { kind: 'dir' });
    },
  };
}

export interface Harness {
  calls: Call[];
  fs: ReturnType<typeof memFs>;
  run: Run;
  clock: { now: number };
  now(): number;
  sleep(ms: number): Promise<void>;
  /** Frames returned by successive `scrot` calls (last one repeats). */
  frames: Buffer[];
  tesseractTsv: string;
  /** Per-binary canned results, consulted before the built-in fakes. */
  canned: Map<string, RunResult>;
}

export function harness(): Harness {
  const calls: Call[] = [];
  const fs = memFs();
  const clock = { now: 1_000 };
  let shot = 0;
  const h: Harness = {
    calls,
    fs,
    clock,
    frames: [fakePng(1280, 800, 'a')],
    tesseractTsv: '',
    canned: new Map(),
    now: () => clock.now,
    async sleep(ms) {
      clock.now += ms;
    },
    run: async (binary, argv, opts) => {
      calls.push({ binary, argv, input: opts?.input });
      const canned = h.canned.get(binary);
      if (canned) return canned;
      if (binary === 'scrot') {
        const frame = h.frames[Math.min(shot, h.frames.length - 1)] ?? fakePng(1, 1);
        shot += 1;
        await fs.writeFile(argv[argv.length - 1] ?? '', frame);
        return { code: 0, stdout: Buffer.alloc(0), stderr: '' };
      }
      if (binary === 'xdotool' && argv[0] === 'getdisplaygeometry') {
        return { code: 0, stdout: Buffer.from('1280 800\n'), stderr: '' };
      }
      if (binary === 'tesseract') {
        return { code: 0, stdout: Buffer.from(h.tesseractTsv), stderr: '' };
      }
      return { code: 0, stdout: Buffer.alloc(0), stderr: '' };
    },
  };
  return h;
}

export function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/** Narrows a reply field without a cast; throws (failing the test) on a shape mismatch. */
export function num(r: Record<string, unknown>, key: string): number {
  const v = r[key];
  if (typeof v !== 'number') throw new Error(`${key} is not a number: ${JSON.stringify(r)}`);
  return v;
}
export function str(r: Record<string, unknown>, key: string): string {
  const v = r[key];
  if (typeof v !== 'string') throw new Error(`${key} is not a string: ${JSON.stringify(r)}`);
  return v;
}
export function bool(r: Record<string, unknown>, key: string): boolean {
  const v = r[key];
  if (typeof v !== 'boolean') throw new Error(`${key} is not a boolean: ${JSON.stringify(r)}`);
  return v;
}
export function list(r: Record<string, unknown>, key: string): unknown[] {
  const v = r[key];
  if (!Array.isArray(v)) throw new Error(`${key} is not an array: ${JSON.stringify(r)}`);
  return v;
}
