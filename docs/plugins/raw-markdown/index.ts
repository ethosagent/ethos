/**
 * Raw-markdown endpoint — every doc URL `<route>` also resolves at `<route>.md`
 * returning the source markdown with front-matter stripped (no JSX, no
 * Docusaurus chrome). Agents that don't know the per-page convention fall
 * back to `llms-full.txt`; agents that do skip HTML parsing entirely by
 * pulling the raw file.
 *
 * Implementation: `postBuild` walks `docs/content/` through the shared page
 * reader (scripts/guide/pages.ts, so the route rule matches llms.txt) and
 * writes `<route>.md` into the build dir. Each file opens with a header —
 * `# <title>`, `Source:`, `Last updated:` (git commit date of the source
 * file) and `Description:` — then the body. Single source of truth stays the
 * canonical markdown — no compile step in between.
 *
 * Per the docs skill, references/seo-aeo.md § "Agent-readable surface".
 */

import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { LoadContext, Plugin } from '@docusaurus/types';
import { collectPages, type PageInfo } from '../../scripts/guide/pages';

interface PluginOptions {
  /** Folder under the Docusaurus site root holding the content tree. */
  contentDir?: string;
}

/** The `.md` twin of a docs route: `/docs/using/quickstart` → `/docs/using/quickstart.md`. */
export function markdownPathFor(route: string): string {
  return `${route.replace(/\/+$/, '')}.md`;
}

/**
 * The served paths (relative to the build dir) a page's markdown is written to. The first is
 * `<route>.md`, the URL llms.txt and the HTML `rel="alternate"` link name. Pages whose `slug:`
 * renames them were once mirrored at their file path instead (`platforms/slack.md` for the route
 * `/docs/platforms/platform-slack`); that path is kept as a second copy so old links still resolve.
 */
export function mirrorTargets(page: Pick<PageInfo, 'relPath' | 'route'>): string[] {
  const primary = markdownPathFor(page.route).replace(/^\//, '');
  const legacy = `docs/${page.relPath.replace(/\.mdx$/, '.md')}`;
  return legacy === primary ? [primary] : [primary, legacy];
}

/**
 * The served markdown: a header naming the page, its canonical HTML URL, the last commit date and
 * the description, then the body with front matter already stripped. A body that already opens
 * with an H1 keeps it, and the header lines go under it, so no page carries two H1s.
 */
export function renderMarkdownMirror(
  page: Pick<PageInfo, 'title' | 'description' | 'body' | 'route'>,
  siteUrl: string,
  lastUpdated: string | undefined,
): string {
  let body = page.body.trim();
  let heading = `# ${page.title}`;
  const h1 = body.match(/^# [^\n]*/);
  if (h1) {
    heading = h1[0];
    body = body.slice(h1[0].length).trim();
  }
  const meta = [`Source: ${siteUrl}${page.route}`];
  if (lastUpdated) meta.push(`Last updated: ${lastUpdated}`);
  if (page.description) meta.push(`Description: ${page.description}`);
  return `${heading}\n\n${meta.join('\n')}\n\n${body}\n`;
}

/**
 * Last commit date (YYYY-MM-DD) per content file, keyed by path relative to `contentDir`, from one
 * `git log` pass. Empty when git or the history is unavailable — the header then omits the line.
 * A shallow clone gives every file the date of the newest commit it holds.
 */
export function gitLastUpdated(contentDir: string): Map<string, string> {
  const dates = new Map<string, string>();
  let out: string;
  try {
    out = execFileSync('git', ['log', '--format=%x01%cs', '--name-only', '--relative', '--', '.'], {
      cwd: contentDir,
      encoding: 'utf8',
      maxBuffer: 64 * 1024 * 1024,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
  } catch {
    return dates;
  }
  let current = '';
  for (const line of out.split('\n')) {
    if (line.startsWith('\x01')) current = line.slice(1).trim();
    else if (line && current && !dates.has(line)) dates.set(line, current);
  }
  return dates;
}

export default function rawMarkdownPlugin(
  context: LoadContext,
  options: PluginOptions = {},
): Plugin<unknown> {
  const contentDir = options.contentDir ?? 'content';
  const siteUrl = context.siteConfig.url;

  return {
    name: 'ethos-raw-markdown',

    async postBuild({ outDir, siteDir }) {
      const sourceRoot = join(siteDir, contentDir);
      const dates = gitLastUpdated(sourceRoot);
      let written = 0;
      let dated = 0;
      for (const page of collectPages(sourceRoot)) {
        const lastUpdated = dates.get(page.relPath);
        if (lastUpdated) dated++;
        const md = renderMarkdownMirror(page, siteUrl, lastUpdated);
        for (const target of mirrorTargets(page)) {
          const file = join(outDir, target);
          mkdirSync(dirname(file), { recursive: true });
          writeFileSync(file, md, 'utf8');
        }
        written++;
      }
      console.log(`[raw-md] wrote ${written} markdown pages (${dated} with a git date)`);
    },
  };
}
