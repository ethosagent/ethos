import { dirname, join } from 'node:path';
import type { Storage } from '@ethosagent/types';

/**
 * Recursive copy through `Storage`; a missing `srcDir` copies nothing. Files
 * already at `destDir` are overwritten, so a second copy overlays the first
 * (the D4 gate's fixture + solution workspace). Shared by `SuiteRunner` (the
 * attempt's `checker/` mount) and the validity gate (`validity-runner.ts`).
 */
export async function copyTree(storage: Storage, srcDir: string, destDir: string): Promise<void> {
  if (!(await storage.exists(srcDir))) return;
  await storage.mkdir(destDir);
  for (const entry of await storage.listEntries(srcDir)) {
    const src = join(srcDir, entry.name);
    const dest = join(destDir, entry.name);
    if (entry.isDir) {
      await copyTree(storage, src, dest);
    } else {
      const bytes = await storage.readBytes(src);
      if (bytes !== null) {
        await storage.mkdir(dirname(dest));
        await storage.write(dest, bytes);
      }
    }
  }
}
