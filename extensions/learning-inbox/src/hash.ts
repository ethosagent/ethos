// Leaf module: `sha256Hex` has no imports of its own, so `store.ts` and `variant-content.ts` can both use it.

import { createHash } from 'node:crypto';

/** sha256, lowercase hex. Exported because the replay and promote paths hash the same bytes. */
export function sha256Hex(content: string): string {
  return createHash('sha256').update(content, 'utf8').digest('hex');
}
