import type { Storage, StorageDirEntry } from '@ethosagent/types';

/**
 * Inert `Storage` double: every read misses, every write is dropped. Test
 * doubles extend it and override only the methods their scenario exercises,
 * so they stay in step with the full `Storage` contract.
 */
export class StubStorage implements Storage {
  async read(_path: string): Promise<string | null> {
    return null;
  }
  async readBytes(_path: string): Promise<Uint8Array | null> {
    return null;
  }
  async exists(_path: string): Promise<boolean> {
    return false;
  }
  async mtime(_path: string): Promise<number | null> {
    return null;
  }
  async list(_dir: string): Promise<string[]> {
    return [];
  }
  async listEntries(_dir: string): Promise<StorageDirEntry[]> {
    return [];
  }
  async write(_path: string, _content: string | Uint8Array): Promise<void> {}
  async append(_path: string, _content: string): Promise<void> {}
  async writeAtomic(_path: string, _content: string | Uint8Array): Promise<void> {}
  async mkdir(_dir: string): Promise<void> {}
  async remove(_path: string): Promise<void> {}
  async rename(_from: string, _to: string): Promise<void> {}
  async chmod(_path: string, _mode: number): Promise<void> {}
}
