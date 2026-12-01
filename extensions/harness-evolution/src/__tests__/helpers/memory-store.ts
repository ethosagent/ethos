import type { ContentStore } from '@ethosagent/types';
import { sha256Hex } from '../../manifest';

/** In-memory `ContentStore` for engine tests. */
export class MemoryStore implements ContentStore {
  readonly blobs = new Map<string, string>();
  async put(c: string) {
    const h = sha256Hex(c);
    this.blobs.set(h, c);
    return h;
  }
  async get(h: string) {
    return this.blobs.get(h) ?? null;
  }
  async has(h: string) {
    return this.blobs.has(h);
  }
  hash(c: string) {
    return sha256Hex(c);
  }
}
