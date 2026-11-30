// The one content walk for the docs site's generators: flat front matter, the docs route for a
// page and the raw page text (V11). generate-guide.ts and generate-llms.ts both import it, so a
// route rule is fixed in one place. Limitation: Docusaurus also strips number prefixes from
// directories and maps category-index files (`index.md`, `<dir>/<dir>.md`) to the directory;
// docs/content has none of those, and docs-check.ts and the real-slug test below would show one.

import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, posix, relative, sep } from 'node:path';

export interface PageInfo {
  relPath: string;
  route: string;
  title: string;
  description: string;
  /** The `kind:` front-matter value, unvalidated ("decision" is a real value). */
  kind: string | undefined;
  /** First path segment, or `_root` for a page at the content root. */
  section: string;
  /** `agent: false` hides a page from llms.txt, not from the site. */
  agent: boolean;
  /** The `audience:` front-matter value, unvalidated. */
  audience: string | undefined;
  /** The page after the front matter, untrimmed. */
  body: string;
  /** The whole file, front matter included. V11 searches it. */
  raw: string;
}

/** Flat `key: value` front matter, as every Ethos doc uses. LF and CRLF files parse the same. */
export function parseFrontMatter(source: string): { fm: Record<string, string>; body: string } {
  const match = source.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)([\s\S]*)$/);
  if (!match) return { fm: {}, body: source };
  const fm: Record<string, string> = {};
  for (const line of (match[1] ?? '').split(/\r?\n/)) {
    const m = line.match(/^([a-zA-Z_]+):\s*(.*)$/);
    if (!m) continue;
    let value = (m[2] ?? '').trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    fm[m[1] ?? ''] = value;
  }
  return { fm, body: match[2] ?? '' };
}

/**
 * Docusaurus rule (plugin-content-docs lib/slug.js `computeSlug`): a `slug:` starting with `/` is
 * the whole route under `/docs` (`/` is `/docs`); any other slug is resolved against the file's
 * directory, so `platforms/slack.md` with `slug: platform-slack` is `/docs/platforms/platform-slack`.
 */
export function routeFor(relPath: string, slug: string | undefined): string {
  if (slug === '/') return '/docs';
  if (slug?.startsWith('/')) return `/docs/${slug.replace(/^\/+/, '').replace(/\/+$/, '')}`;
  const segments = relPath
    .replace(/\.(md|mdx)$/, '')
    .replaceAll(sep, '/')
    .split('/');
  if (slug && slug !== segments[segments.length - 1]) {
    const dir = segments.slice(0, -1).join('/');
    return `/docs/${posix.normalize(dir ? `${dir}/${slug}` : slug)}`;
  }
  return `/docs/${segments.join('/')}`;
}

function walk(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir).sort()) {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) out.push(...walk(full));
    else if (entry.endsWith('.md') || entry.endsWith('.mdx')) out.push(full);
  }
  return out;
}

export function collectPages(contentDir: string): PageInfo[] {
  const pages: PageInfo[] = [];
  for (const filePath of walk(contentDir)) {
    const raw = readFileSync(filePath, 'utf8');
    const { fm, body } = parseFrontMatter(raw);
    const relPath = relative(contentDir, filePath).replaceAll(sep, '/');
    const first = relPath.split('/')[0] ?? '';
    pages.push({
      relPath,
      route: routeFor(relPath, fm.slug),
      title: fm.title ?? relPath,
      description: fm.description ?? '',
      kind: fm.kind,
      audience: fm.audience,
      body,
      section: relPath.includes('/') ? first : '_root',
      agent: fm.agent !== 'false',
      raw,
    });
  }
  return pages.sort((a, b) => (a.relPath < b.relPath ? -1 : a.relPath > b.relPath ? 1 : 0));
}
