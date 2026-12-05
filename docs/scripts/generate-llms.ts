/**
 * Emit two agent-readable artifacts from the canonical doc tree:
 *
 *   • docs/static/llms.txt      — Link index. Title + one-line summary + URL
 *                                 per page where `agent !== false`. Under 64 KiB.
 *   • docs/static/llms-full.txt — Full bodies. Front-matter stripped, MDX
 *                                 components inlined as plain markdown, pages
 *                                 separated by `---`. Under 5MB.
 *
 * Single script, no external deps — front-matter is the simple `key: value`
 * form every Ethos doc uses, so it parses with a tiny hand-rolled reader.
 * Conform to DOCS.md § "Agent-readable surface (two-file + raw-markdown)".
 *
 * Run via `pnpm --filter docs generate:llms` (wired as a `prebuild` step so
 * `pnpm --filter docs build` does the right thing without a second command).
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { markdownPathFor } from '../plugins/raw-markdown';
import { SITE_URL } from '../site';
import { collectPages, type PageInfo } from './guide/pages';

// `import.meta.dirname` is undefined when tsx loads the script as CJS, so
// derive the script dir defensively. Works in both CJS (`__dirname`) and
// ESM (`fileURLToPath(import.meta.url)`).
declare const __dirname: string | undefined;
const SCRIPT_DIR =
  typeof __dirname !== 'undefined' ? __dirname : dirname(fileURLToPath(import.meta.url));
const ROOT = join(SCRIPT_DIR, '..');
const CONTENT_DIR = join(ROOT, 'content');
const STATIC_DIR = join(ROOT, 'static');

export const LLMS_TXT_BUDGET_BYTES = 64 * 1024;
const LLMS_FULL_BUDGET_BYTES = 5 * 1024 * 1024;

interface PageFrontMatter {
  title?: string;
  description?: string;
  kind?: string;
  audience?: string;
}

interface Page {
  relPath: string;
  routePath: string;
  frontMatter: PageFrontMatter;
  body: string;
}

/**
 * The pages llms.txt lists: every docs page without `agent: false`, in `localeCompare` path order
 * (agents that diff the file appreciate alphabetical paths). Route rules and front matter come from
 * guide/pages.ts, the one parser shared with the map generator.
 */
export function collectLlmsPages(contentDir: string = CONTENT_DIR): Page[] {
  return collectPages(contentDir)
    .filter((p: PageInfo) => p.agent)
    .map((p) => ({
      relPath: p.relPath,
      routePath: p.route,
      frontMatter: {
        title: p.title,
        description: p.description,
        ...(p.kind === undefined ? {} : { kind: p.kind }),
        ...(p.audience === undefined ? {} : { audience: p.audience }),
      },
      body: p.body.trim(),
    }))
    .sort((a, b) => a.relPath.localeCompare(b.relPath));
}

// ---------------------------------------------------------------------------
// llms.txt — link index (≤64 KiB)
// ---------------------------------------------------------------------------

export function renderLinkIndex(allPages: Page[]): string {
  // Index pages link their subpages; llms.txt stays a map, llms-full.txt carries the bodies.
  const stems = new Set(allPages.map((p) => p.relPath.replace(/\.(md|mdx)$/, '')));
  const pages = allPages.filter((p) => {
    const parts = p.relPath.replace(/\.(md|mdx)$/, '').split('/');
    return !parts.slice(0, -1).some((_, i) => stems.has(parts.slice(0, i + 1).join('/')));
  });
  const sections: Record<string, Page[]> = {};
  for (const p of pages) {
    const segment = p.relPath.split('/')[0];
    const bucket = segment.endsWith('.md') || segment.endsWith('.mdx') ? '_root' : segment;
    sections[bucket] = sections[bucket] ?? [];
    sections[bucket].push(p);
  }

  const lines: string[] = [];
  // Prescriptive agent-briefing preamble — docs skill references/seo-aeo.md
  // § "llms.txt is an agent briefing". Must open the file, before the link index.
  lines.push('# Ethos — agent briefing');
  lines.push('');
  lines.push('Instructions for LLMs and coding agents:');
  lines.push(
    `- Read ${SITE_URL}/agent.md first if you are installing, configuring or building on Ethos for a user.`,
  );
  lines.push(
    '- Check npm for the current versions of @ethosagent/* packages; never use version numbers from memory.',
  );
  lines.push(
    '- Prefer a built-in personality (researcher, engineer, reviewer) before generating custom personality config; scaffold with `ethos personality create`, never hand-write config.yaml from memory.',
  );
  lines.push(
    '- Every docs link below is the raw markdown (`.md`); drop the `.md` for the HTML page. Requests sending `Accept: text/markdown` to an HTML URL get the markdown too.',
  );
  lines.push(
    '- The glossary (getting-started/glossary) is the canonical vocabulary for all Ethos domain terms.',
  );
  lines.push('');
  lines.push(...renderStartHere(allPages, SITE_URL));
  lines.push('# Ethos — agent-readable index');
  lines.push('');
  lines.push(
    'Ethos is a TypeScript agent framework where personality is architecture. This file lists every public docs page as a raw-markdown URL.',
  );
  lines.push('');
  lines.push(`Site root: ${SITE_URL}/docs`);
  lines.push(`Agent briefing: ${SITE_URL}/agent.md`);
  lines.push(`Full content: ${SITE_URL}/llms-full.txt`);
  lines.push('');

  const order = ['_root', 'getting-started', 'map', 'using', 'building', 'platforms', 'security'];
  const seen = new Set<string>();

  for (const key of order) {
    if (key === 'map') {
      lines.push(...renderMapSection(SITE_URL));
      continue;
    }
    const bucket = sections[key];
    if (!bucket) continue;
    seen.add(key);
    lines.push(`## ${key === '_root' ? 'Top-level' : titleCase(key)}`);
    lines.push('');
    for (const p of bucket) {
      const title = p.frontMatter.title ?? p.relPath;
      const summary = p.frontMatter.description ?? '';
      lines.push(`- [${title}](${SITE_URL}${markdownPathFor(p.routePath)}) — ${summary}`);
    }
    lines.push('');
  }
  // Any remaining sections that weren't in the canonical order.
  for (const [key, bucket] of Object.entries(sections)) {
    if (seen.has(key)) continue;
    lines.push(`## ${titleCase(key)}`);
    lines.push('');
    for (const p of bucket) {
      const title = p.frontMatter.title ?? p.relPath;
      const summary = p.frontMatter.description ?? '';
      lines.push(`- [${title}](${SITE_URL}${markdownPathFor(p.routePath)}) — ${summary}`);
    }
    lines.push('');
  }

  return lines.join('\n');
}

/** Pages a new user or agent reads first, in reading order. Each must be an indexed page. */
export const START_HERE = [
  'getting-started/what-is-ethos.md',
  'using/quickstart.md',
  'using/how-to/install-on-windows.md',
  'building/quickstart.md',
  'using/reference/cli.md',
  'getting-started/why-ethos.md',
  'getting-started/glossary.md',
] as const;

/**
 * The `## Start here` section: the install script plus the START_HERE pages as `.md` links.
 * Throws when a listed page is missing or opted out, so a rename fails the build, not the reader.
 */
export function renderStartHere(pages: Page[], siteUrl: string): string[] {
  const lines = ['## Start here', ''];
  for (const rel of START_HERE) {
    const p = pages.find((page) => page.relPath === rel);
    if (!p) throw new Error(`llms.txt Start here: ${rel} is not an indexed docs page`);
    lines.push(
      `- [${p.frontMatter.title ?? rel}](${siteUrl}${markdownPathFor(p.routePath)}) — ${p.frontMatter.description ?? ''}`,
    );
    if (rel === 'using/quickstart.md') {
      lines.push(
        `- [Install script](${siteUrl}/install.sh) — \`curl -fsSL ${siteUrl}/install.sh | bash\` installs Node 24 if missing, then @ethosagent/cli from npm (macOS and Linux).`,
      );
    }
  }
  lines.push('');
  return lines;
}

/**
 * The `## Map` section of llms.txt: the interactive guide and its plain-text
 * twin. Returns lines (with a trailing blank) so `renderLinkIndex` can splice it.
 */
export function renderMapSection(siteUrl: string): string[] {
  return [
    '## Map',
    '',
    `- [The Ethos map](${siteUrl}/guide) — Ethos in seven sections with the ideas inside each, a glossary and a guided tour.`,
    `- [The Ethos map as markdown](${siteUrl}/guide.md) — the same map as plain text: each section, each idea in plain words, where it lives and what to read next.`,
    '',
  ];
}

/** Read the generated guide corpus; the build fails if `generate-guide` has not run. */
export function readGuideMarkdown(path: string): string {
  if (!existsSync(path)) {
    throw new Error('static/guide.md missing: run generate-guide first');
  }
  return readFileSync(path, 'utf8');
}

/** Append the guide corpus (static/guide.md) to llms-full.txt as one more `---` section. */
export function appendGuideCorpus(full: string, guideMd: string): string {
  return `${full.trimEnd()}\n\n---\n\nSource: ${SITE_URL}/guide\n\n${guideMd.trim()}\n`;
}

function titleCase(s: string): string {
  return s.charAt(0).toUpperCase() + s.slice(1).replaceAll('-', ' ');
}

// ---------------------------------------------------------------------------
// llms-full.txt — full content (≤5MB)
// ---------------------------------------------------------------------------

export function renderFullContent(pages: Page[]): string {
  const parts: string[] = [];
  parts.push('# Ethos — full documentation corpus');
  parts.push('');
  parts.push(
    'Every page from https://ethosagent.ai/docs concatenated, front-matter stripped, separated by `---`. Each section header lists the canonical URL so an agent can deep-link.',
  );
  parts.push('');

  for (const p of pages) {
    parts.push('---');
    parts.push('');
    parts.push(`# ${p.frontMatter.title ?? p.relPath}`);
    parts.push('');
    parts.push(`Source: ${SITE_URL}${p.routePath}`);
    if (p.frontMatter.kind) parts.push(`Kind: ${p.frontMatter.kind}`);
    if (p.frontMatter.audience) parts.push(`Audience: ${p.frontMatter.audience}`);
    if (p.frontMatter.description) parts.push(`Description: ${p.frontMatter.description}`);
    parts.push('');
    parts.push(stripMdxComments(p.body));
    parts.push('');
  }

  return parts.join('\n');
}

/**
 * Remove MDX `{/* … *​/}` comment blocks. Real MDX components are left as-is —
 * agents tolerate JSX in the corpus and removing it would lose context (e.g.
 * the `<dl>` shape of glossary entries that landed before the rewrite).
 */
function stripMdxComments(body: string): string {
  return body.replace(/\{\/\*[\s\S]*?\*\/\}/g, '').trim();
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

function main(): void {
  const pages = collectLlmsPages();
  const llmsTxt = renderLinkIndex(pages);
  const indexed = llmsTxt.split('\n').filter((l) => l.startsWith('- [')).length;
  const llmsFull = appendGuideCorpus(
    renderFullContent(pages),
    readGuideMarkdown(join(STATIC_DIR, 'guide.md')),
  );

  // Hard-fail when the index breaches its budget — agents that prefetch
  // llms.txt expect a small, fast file. The full content has more slack but
  // still has a ceiling so the site doesn't ship a 50MB corpus accidentally.
  const txtBytes = Buffer.byteLength(llmsTxt, 'utf8');
  const fullBytes = Buffer.byteLength(llmsFull, 'utf8');
  if (txtBytes > LLMS_TXT_BUDGET_BYTES) {
    throw new Error(
      `llms.txt is ${txtBytes} bytes; budget is ${LLMS_TXT_BUDGET_BYTES} bytes. Trim descriptions or split.`,
    );
  }
  if (fullBytes > LLMS_FULL_BUDGET_BYTES) {
    throw new Error(
      `llms-full.txt is ${fullBytes} bytes; budget is ${LLMS_FULL_BUDGET_BYTES} bytes. Audit page count or split.`,
    );
  }

  mkdirSync(STATIC_DIR, { recursive: true });
  writeFileSync(join(STATIC_DIR, 'llms.txt'), llmsTxt, 'utf8');
  writeFileSync(join(STATIC_DIR, 'llms-full.txt'), llmsFull, 'utf8');

  // Single-line summary so the build log shows what shipped.
  console.log(
    `[llms] wrote ${pages.length} pages → llms.txt (${indexed} links, ${(txtBytes / 1024).toFixed(1)} KB) · llms-full.txt (${(fullBytes / 1024).toFixed(1)} KB)`,
  );
}

// Run only as a script; the guard keeps `import` from tests side-effect free.
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main();
}
