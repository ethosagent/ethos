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
  doc: { label: 'Doc', shape: 'sphere', token: '--ethos-link' },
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

/** Page anchors on /guide (V7). `tour-<n>` is matched by prefix. */
export const RESERVED_IDS = ['tour', 'index', 'map', 'nodes', '__docusaurus'] as const;

export function isReservedId(id: string): boolean {
  return (RESERVED_IDS as readonly string[]).includes(id) || id.startsWith('tour-');
}

export const NODE_ID_PATTERN = /^[a-z0-9][a-z0-9-]{1,47}$/;
export const GITHUB_PREFIX = 'https://github.com/ethosagent/ethos/';

/** A `Link.href`: a docs route (fragment allowed) or a GitHub URL in this repo. */
export function isAllowedHref(href: string): boolean {
  if (href.startsWith(GITHUB_PREFIX)) return href.length > GITHUB_PREFIX.length;
  return /^\/docs\/[A-Za-z0-9._~/#-]*$/.test(href) && !href.includes('//');
}
