// Zod-free tables shared by the generator, the SSR index and the browser.
// The client imports from here (or `import type` from ./schema), never the
// zod schemas, so zod stays out of every route chunk. This file must not
// import anything: schema.test.ts pins that.

export const NODE_KINDS = [
  'concept',
  'personality',
  'layer',
  'package',
  'app',
  'extension',
  'extension-family',
  'tool',
  'doc',
] as const;
export type NodeKind = (typeof NODE_KINDS)[number];

export const EDGE_KINDS = [
  'depends-on',
  'in-layer',
  'member-of',
  'uses-tool',
  'explains',
  'implements',
  'relates',
] as const;
export type EdgeKind = (typeof EDGE_KINDS)[number];

export const DOC_KINDS = ['tutorial', 'how-to', 'reference', 'explanation'] as const;
export type DocKind = (typeof DOC_KINDS)[number];

export const ACCENTS = ['researcher', 'engineer', 'reviewer'] as const;
export type Accent = (typeof ACCENTS)[number];

export const SNIPPET_LANGS = ['bash', 'yaml', 'ts', 'json'] as const;
export type SnippetLang = (typeof SNIPPET_LANGS)[number];

/** Direction-aware edge labels (D3). Shared by the panel, legend, guide.md and the SSR index. */
export const EDGE_LABELS: Record<EdgeKind, { outgoing: string; incoming: string }> = {
  'depends-on': { outgoing: 'Depends on', incoming: 'Used by' },
  'in-layer': { outgoing: 'In layer', incoming: 'Contains' },
  'member-of': { outgoing: 'Member of', incoming: 'Members' },
  'uses-tool': { outgoing: 'Uses tool', incoming: 'Used by personality' },
  explains: { outgoing: 'Explains', incoming: 'Explained by' },
  implements: { outgoing: 'Implements', incoming: 'Implemented by' },
  relates: { outgoing: 'Related', incoming: 'Related' },
};

export type KindShape = 'sphere' | 'octahedron' | 'box' | 'cylinder' | 'cone' | 'plane';

/**
 * One table for the 3D mesh, the legend swatch and the panel's kind badge (CP-2).
 * `token` is a CSS custom property read at runtime; no hex lives in TypeScript.
 * Shape carries the kind first; tone is neutral (DESIGN.md), and only a
 * personality node swaps its token for `ACCENT_TOKEN[accent]`.
 */
export const KIND_STYLE: Record<NodeKind, { label: string; shape: KindShape; token: string }> = {
  concept: { label: 'Concept', shape: 'sphere', token: '--ethos-text-primary' },
  // Not --ethos-link: that is var(--ethos-accent-researcher-text), which is #4a9eff in dark
  // mode, the researcher accent. Only personality nodes may wear an accent. Doc nodes are
  // tertiary text: a quieter tone than concept (primary) on the same sphere, and distinct
  // from layer/extension-family (also tertiary) by shape.
  doc: { label: 'Doc', shape: 'sphere', token: '--ethos-text-tertiary' },
  personality: { label: 'Personality', shape: 'octahedron', token: '--ethos-text-primary' },
  tool: { label: 'Tool', shape: 'octahedron', token: '--ethos-text-secondary' },
  layer: { label: 'Layer', shape: 'plane', token: '--ethos-text-tertiary' },
  package: { label: 'Package', shape: 'box', token: '--ethos-text-secondary' },
  app: { label: 'App', shape: 'cylinder', token: '--ethos-text-secondary' },
  extension: { label: 'Extension', shape: 'cone', token: '--ethos-text-secondary' },
  'extension-family': { label: 'Extension family', shape: 'cone', token: '--ethos-text-tertiary' },
};

export const ACCENT_TOKEN: Record<Accent, string> = {
  researcher: '--ethos-accent-researcher',
  engineer: '--ethos-accent-engineer',
  reviewer: '--ethos-accent-reviewer',
};

/** Page anchors on /guide (V7). */
export const RESERVED_IDS = [
  'tour',
  'index',
  'index-heading',
  'map',
  'nodes',
  '__docusaurus',
] as const;

/** `tour-<n>` and GuideIndex's `kind-<kind>` headings are anchors matched by prefix. */
export const RESERVED_PREFIXES = ['tour-', 'kind-'] as const;

export function isReservedId(id: string): boolean {
  return (
    (RESERVED_IDS as readonly string[]).includes(id) ||
    RESERVED_PREFIXES.some((p) => id.startsWith(p))
  );
}

/** Group order for NodeNav, the list, the legend and GuideIndex. */
export const KIND_ORDER: readonly NodeKind[] = [
  'concept',
  'personality',
  'layer',
  'package',
  'app',
  'extension-family',
  'extension',
  'tool',
  'doc',
];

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
export function outsideCode(text: string): string {
  return text.replace(CODE_SPAN, '');
}

/** True when `text` has a `<` outside a code span. `Promise<void>` in backticks is fine. */
export function containsRawHtml(text: string): boolean {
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
