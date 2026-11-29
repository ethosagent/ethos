import { join } from 'node:path';
import type { Storage } from '@ethosagent/types';

/**
 * Scan a personality's `ui/` folder once, at composition time, for the Canvas
 * template catalog the UI-guidance injector advertises. Per-turn listing is
 * forbidden here: the injector's content must stay byte-identical across turns
 * or it breaks the static prompt prefix.
 *
 * Descriptions are best-effort — the first HTML comment, else the `<title>`.
 * Any failure (missing folder, unreadable file) yields no catalog rather than
 * failing composition.
 */
export async function scanUiTemplates(
  storage: Storage,
  personalityDir: string,
): Promise<Array<{ name: string; description?: string }>> {
  const dir = join(personalityDir, 'ui');
  try {
    const entries = await storage.listEntries(dir);
    const files = entries
      .filter((e) => !e.isDir && e.name.endsWith('.html'))
      .map((e) => e.name)
      .sort(); // deterministic order — the prompt prefix depends on it
    const catalog: Array<{ name: string; description?: string }> = [];
    for (const file of files) {
      const name = file.slice(0, -'.html'.length);
      let description: string | undefined;
      try {
        const html = await storage.read(join(dir, file));
        description = html ? templateDescription(html) : undefined;
      } catch {
        description = undefined;
      }
      catalog.push(description ? { name, description } : { name });
    }
    return catalog;
  } catch {
    return [];
  }
}

/** First HTML comment, else `<title>`; single line, trimmed, capped. */
function templateDescription(html: string): string | undefined {
  const comment = /<!--([\s\S]*?)-->/.exec(html)?.[1];
  const title = /<title>([\s\S]*?)<\/title>/i.exec(html)?.[1];
  for (const candidate of [comment, title]) {
    const line = candidate?.trim().split('\n')[0]?.trim();
    if (line) return line.slice(0, 160);
  }
  return undefined;
}
