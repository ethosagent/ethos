// The fake provider's in-memory filesystem. Never the host's: there is no
// `node:fs` here, and `fake-provider.test.ts` scans this directory to keep it
// that way (plan 08 S5).

import { posix } from 'node:path';

export interface FakeFsJson {
  files: Record<string, string>;
  dirs: string[];
}

export class FakeFs {
  private readonly files = new Map<string, Uint8Array>();
  private readonly dirs = new Set<string>(['/']);

  static resolve(path: string, cwd: string): string {
    return (
      posix.normalize(posix.isAbsolute(path) ? path : posix.join(cwd, path)).replace(/\/+$/, '') ||
      '/'
    );
  }

  mkdirp(dir: string): void {
    let cur = dir;
    while (cur !== '/' && !this.dirs.has(cur)) {
      this.dirs.add(cur);
      cur = posix.dirname(cur);
    }
  }

  isDir(path: string): boolean {
    return this.dirs.has(path);
  }

  isFile(path: string): boolean {
    return this.files.has(path);
  }

  read(path: string): Uint8Array | null {
    return this.files.get(path) ?? null;
  }

  readText(path: string): string | null {
    const b = this.files.get(path);
    return b ? new TextDecoder().decode(b) : null;
  }

  /** Write a file; the parent directory must exist. False when it does not. */
  write(path: string, data: Uint8Array | string): boolean {
    if (!this.dirs.has(posix.dirname(path)) || this.dirs.has(path)) return false;
    this.files.set(path, typeof data === 'string' ? new TextEncoder().encode(data) : data);
    return true;
  }

  append(path: string, text: string): boolean {
    return this.write(path, (this.readText(path) ?? '') + text);
  }

  /** Immediate children of a directory, sorted; null when it is not one. */
  list(dir: string): string[] | null {
    if (!this.dirs.has(dir)) return null;
    const prefix = dir === '/' ? '/' : `${dir}/`;
    const names = new Set<string>();
    for (const p of [...this.files.keys(), ...this.dirs]) {
      if (p !== dir && p.startsWith(prefix)) names.add(p.slice(prefix.length).split('/')[0] ?? '');
    }
    names.delete('');
    return [...names].sort();
  }

  /** Every file at or under `path`, sorted. */
  walk(path: string): string[] {
    if (this.files.has(path)) return [path];
    const prefix = path === '/' ? '/' : `${path}/`;
    return [...this.files.keys()].filter((p) => p.startsWith(prefix)).sort();
  }

  /** Remove a file, or a directory when `recursive`. False when nothing matched. */
  remove(path: string, recursive: boolean): boolean {
    if (this.files.delete(path)) return true;
    if (!this.dirs.has(path) || path === '/') return false;
    const prefix = `${path}/`;
    const inside = [...this.files.keys(), ...this.dirs].some((p) => p.startsWith(prefix));
    if (inside && !recursive) return false;
    for (const p of [...this.files.keys()]) if (p.startsWith(prefix)) this.files.delete(p);
    for (const d of [...this.dirs]) if (d === path || d.startsWith(prefix)) this.dirs.delete(d);
    return true;
  }

  clone(): FakeFs {
    const c = new FakeFs();
    for (const d of this.dirs) c.dirs.add(d);
    for (const [p, b] of this.files) c.files.set(p, new Uint8Array(b));
    return c;
  }

  toJSON(): FakeFsJson {
    const files: Record<string, string> = {};
    for (const [p, b] of this.files) files[p] = Buffer.from(b).toString('base64');
    return { files, dirs: [...this.dirs] };
  }

  static fromJSON(json: FakeFsJson): FakeFs {
    const fs = new FakeFs();
    for (const d of json.dirs) fs.dirs.add(d);
    for (const [p, b64] of Object.entries(json.files)) {
      fs.files.set(p, new Uint8Array(Buffer.from(b64, 'base64')));
    }
    return fs;
  }
}
