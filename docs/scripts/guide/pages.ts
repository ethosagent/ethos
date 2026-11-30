// Content walk for the guide generator: flat front-matter, the docs route for a
// page (same rules as generate-llms.ts) and the raw page text for V11.
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, sep } from 'node:path';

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
  /** The whole file, front matter included. V11 searches it. */
  raw: string;
}

/** Flat `key: value` front matter, as every Ethos doc uses (generate-llms.ts reads the same subset). */
export function parseFrontMatter(source: string): { fm: Record<string, string>; body: string } {
  const match = source.match(/^---\n([\s\S]*?)\n---\n?([\s\S]*)$/);
  if (!match) return { fm: {}, body: source };
  const fm: Record<string, string> = {};
  for (const line of (match[1] ?? '').split('\n')) {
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

/** Docusaurus rule: `slug:` replaces only the last path segment. */
export function routeFor(relPath: string, slug: string | undefined): string {
  if (slug === '/') return '/docs';
  const segments = relPath
    .replace(/\.(md|mdx)$/, '')
    .replaceAll(sep, '/')
    .split('/');
  if (slug && slug !== segments[segments.length - 1]) segments[segments.length - 1] = slug;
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
    const { fm } = parseFrontMatter(raw);
    const relPath = relative(contentDir, filePath).replaceAll(sep, '/');
    const first = relPath.split('/')[0] ?? '';
    pages.push({
      relPath,
      route: routeFor(relPath, fm.slug),
      title: fm.title ?? relPath,
      description: fm.description ?? '',
      kind: fm.kind,
      section: relPath.includes('/') ? first : '_root',
      agent: fm.agent !== 'false',
      raw,
    });
  }
  return pages.sort((a, b) => (a.relPath < b.relPath ? -1 : a.relPath > b.relPath ? 1 : 0));
}
