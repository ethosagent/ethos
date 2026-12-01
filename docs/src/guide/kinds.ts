// Zod-free tables shared by the generator, the SSR index and the browser.
// The client imports from here (or `import type` from ./schema), never the
// zod schemas, so zod stays out of every route chunk. This file must not
// import anything: schema.test.ts pins that.

/** One root hub, seven numbered section hubs, and the concepts inside them (plan D8). */
export const NODE_KINDS = ['root', 'section', 'concept'] as const;
export type NodeKind = (typeof NODE_KINDS)[number];

/** A hub (the root or a section) as against a concept. */
export function isHub(kind: NodeKind): boolean {
  return kind !== 'concept';
}

/**
 * `part-of`: concept -> its section hub, section hub -> the root. `relates`: concept <-> concept.
 * `connects`: section hub <-> section hub, derived by build.ts from the cross-section `relates`
 * links (one edge per pair of sections, `weight` = how many concept links make it).
 */
export const EDGE_KINDS = ['part-of', 'relates', 'connects'] as const;
export type EdgeKind = (typeof EDGE_KINDS)[number];

/** The seven parts of Ethos, in map order: the position is the section's number (01–07). */
export const SECTION_IDS = [
  'start',
  'personality',
  'loop',
  'models',
  'channels',
  'safety',
  'architecture',
] as const;
export type SectionId = (typeof SECTION_IDS)[number];

export const SNIPPET_LANGS = ['bash', 'yaml', 'ts', 'json'] as const;
export type SnippetLang = (typeof SNIPPET_LANGS)[number];

/** The root hub's id: the centre of the map. */
export const ROOT_ID = 'overview';

/** The node id of a section hub: `section-personality`. */
export function sectionNodeId(section: SectionId): string {
  return `section-${section}`;
}

/** 1-based number of a section (its place in SECTION_IDS). */
export function sectionNumber(section: SectionId): number {
  return SECTION_IDS.indexOf(section) + 1;
}

/** `02`: the two-digit form the legend, labels and badges show. */
export function padNumber(n: number): string {
  return String(n).padStart(2, '0');
}

/** Direction-aware edge labels (D3). Shared by the panel, legend, guide.md and the SSR index. */
export const EDGE_LABELS: Record<EdgeKind, { outgoing: string; incoming: string }> = {
  'part-of': { outgoing: 'Part of', incoming: 'Contains' },
  relates: { outgoing: 'Related', incoming: 'Related' },
  connects: { outgoing: 'Connected sections', incoming: 'Connected sections' },
};

/** Edge kinds with no direction: the panel lists them once, as `both`. */
export const UNDIRECTED_EDGE_KINDS: readonly EdgeKind[] = ['relates', 'connects'];

export type KindShape = 'sphere' | 'octahedron';

/** One table for the 3D mesh shape and the glyph (CP-2). Colour comes from the section, not the kind. */
export const KIND_STYLE: Record<NodeKind, { label: string; shape: KindShape }> = {
  root: { label: 'The map', shape: 'sphere' },
  section: { label: 'Section', shape: 'octahedron' },
  concept: { label: 'Concept', shape: 'sphere' },
};

/**
 * CSS custom properties, one per section, defined in src/css/custom.css with light and dark
 * values. No hex lives in TypeScript. Section colour on /guide is an approved deviation from
 * DESIGN.md's neutral-node rule (plan D8); personality accent tokens are never reused here.
 */
export const SECTION_TOKEN: Record<SectionId, string> = {
  start: '--ethos-guide-section-start',
  personality: '--ethos-guide-section-personality',
  loop: '--ethos-guide-section-loop',
  models: '--ethos-guide-section-models',
  channels: '--ethos-guide-section-channels',
  safety: '--ethos-guide-section-safety',
  architecture: '--ethos-guide-section-architecture',
};

/** The root hub has no section: it is drawn in the primary text tone. */
export const ROOT_TOKEN = '--ethos-text-primary';

/** Page anchors on /guide (V7). */
export const RESERVED_IDS = [
  'tour',
  'index',
  'index-heading',
  'map',
  'nodes',
  '__docusaurus',
] as const;

/** `tour-<n>` is a GuideIndex anchor matched by prefix. */
const RESERVED_PREFIXES = ['tour-'] as const;

export function isReservedId(id: string): boolean {
  return (
    (RESERVED_IDS as readonly string[]).includes(id) ||
    RESERVED_PREFIXES.some((p) => id.startsWith(p))
  );
}

export const NODE_ID_PATTERN = /^[a-z0-9][a-z0-9-]{1,47}$/;
export const GITHUB_PREFIX = 'https://github.com/ethosagent/ethos/';

/** A `Link.href`: a docs route (fragment allowed) or a GitHub URL in this repo. */
export function isAllowedHref(href: string): boolean {
  // A `..` segment climbs out of /docs (or out of the repo) once a browser normalises the URL.
  const path = href.split('#')[0] ?? '';
  if (path.split('/').includes('..')) return false;
  if (href.startsWith(GITHUB_PREFIX)) return href.length > GITHUB_PREFIX.length;
  return /^\/docs\/[A-Za-z0-9._~/#-]*$/.test(href) && !href.includes('//');
}

const CODE_SPAN = /`[^`\n]+`/g;

/** The text with every code span removed: what is left is subject to the HTML ban. */
function outsideCode(text: string): string {
  return text.replace(CODE_SPAN, '');
}

/** True when `text` has a `<` outside a code span. `Promise<void>` in backticks is fine. */
function containsRawHtml(text: string): boolean {
  return outsideCode(text).includes('<');
}

/**
 * Why a MarkdownLite body would be rejected: the one rule the generator's schema and the
 * renderer share. `<` is allowed inside code spans (React escapes it, so it is never markup).
 */
export function markdownLiteIssues(text: string): string[] {
  const issues: string[] = [];
  const plain = outsideCode(text);
  if (/^#/m.test(plain)) issues.push('headings are not allowed');
  if (containsRawHtml(text)) issues.push('HTML is not allowed');
  if (plain.includes('![')) issues.push('images are not allowed');
  for (const m of plain.matchAll(/\]\(([^)]*)\)/g)) {
    if (!isAllowedHref(m[1] ?? '')) issues.push(`link href not allowed: ${m[1]}`);
  }
  return issues;
}
