// Pure: sources -> Graph (unlaid-out: x, y, z are 0). No disk, no clock, no randomness.
// Every list is sorted before use, so the output does not depend on input order.
import {
  type EdgeKind,
  type Graph,
  type GraphEdge,
  type GraphNode,
  type Link,
  padNumber,
  ROOT_ID,
  SECTION_IDS,
  type SectionId,
  type SnippetLang,
  sectionNodeId,
  sectionNumber,
  type Term,
  type Tour,
  type Where,
} from '../../src/guide/schema';
import { nodeIndex, sectionLinks } from '../../src/guide/sections';
import type { PageInfo } from './pages';

export const GITHUB = 'https://github.com/ethosagent/ethos/';
const CONFIG_FILE = 'docs/guide/guide.config.yaml';

// ---------------------------------------------------------------------------
// Source types (collect.ts fills them from disk; tests build them by hand)
// ---------------------------------------------------------------------------

/** A "Where it lives" entry as authored, with what collect.ts found on disk. */
export interface WhereInput {
  path: string;
  why: string;
  /** `missing` fails V9. */
  type: 'file' | 'dir' | 'missing';
}
export interface RelatedInput {
  to: string;
  why: string;
}
export interface AuthoredNodeInfo {
  id: string;
  title: string;
  lead: string;
  summary: string;
  body: string;
  docs: Link | null;
  links: Link[];
  snippet?: { lang: SnippetLang; code: string; from: string };
  where: WhereInput[];
  related: RelatedInput[];
  terms?: Term[];
}
export interface HubConfig {
  title: string;
  lead: string;
  docs?: Link;
  links?: Link[];
}
export interface SectionConfig extends HubConfig {
  id: SectionId;
  /** Concept ids in reading order. Every concept is in exactly one section (V9). */
  members: string[];
}
export interface GuideConfig {
  root: HubConfig;
  sections: SectionConfig[];
}
export interface GuideSources {
  pages: PageInfo[];
  authored: AuthoredNodeInfo[];
  tour: Tour;
  config: GuideConfig;
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const cmp = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
const sorted = <T>(a: T[], key: (t: T) => string) => [...a].sort((x, y) => cmp(key(x), key(y)));
const configSource: Link = { label: 'Edit on GitHub', href: `${GITHUB}blob/main/${CONFIG_FILE}` };

/** A repo path as a GitHub URL: `tree/` for a directory, `blob/` for a file. */
export function whereHref(w: Pick<WhereInput, 'path' | 'type'>): string {
  return `${GITHUB}${w.type === 'dir' ? 'tree' : 'blob'}/main/${w.path.replace(/\/+$/, '')}`;
}

/** Cut on a word boundary with an ellipsis, so a `why` stays inside its 100-character limit. */
function clip(text: string, max: number): string {
  if (text.length <= max) return text;
  const cut = text.slice(0, max - 1);
  const space = cut.lastIndexOf(' ');
  return `${(space > 0 ? cut.slice(0, space) : cut).replace(/[,;:]+$/, '')}…`;
}

type Draft = Omit<GraphNode, 'x' | 'y' | 'z' | 'weight'>;
const node = (d: Draft): GraphNode => ({ ...d, x: 0, y: 0, z: 0, weight: 0 });

/** The two ends of an undirected edge, smaller id first. */
const ordered = (a: string, b: string): [string, string] => (a < b ? [a, b] : [b, a]);

// ---------------------------------------------------------------------------
// build
// ---------------------------------------------------------------------------

export function build(src: GuideSources): Graph {
  const nodes: GraphNode[] = [];
  const edges = new Map<string, GraphEdge>();
  const addEdge = (e: GraphEdge) => {
    if (e.source === e.target) return;
    const key = `${e.source}\u0000${e.target}\u0000${e.kind}`;
    if (!edges.has(key)) edges.set(key, e);
  };
  const add = (source: string, target: string, kind: EdgeKind, why: string) =>
    addEdge({ source, target, kind, why });

  const sections = SECTION_IDS.flatMap((id) => src.config.sections.filter((s) => s.id === id));
  const sectionOf = new Map<string, SectionConfig>();
  for (const s of sections) for (const m of s.members) if (!sectionOf.has(m)) sectionOf.set(m, s);
  const titleOf = new Map(src.authored.map((a) => [a.id, a.title]));

  // --- the root: the centre of the map ---
  const root = src.config.root;
  nodes.push(
    node({
      id: ROOT_ID,
      kind: 'root',
      title: root.title,
      lead: root.lead,
      body: '',
      members: [...new Set(sections.map((s) => sectionNodeId(s.id)))],
      where: [],
      docs: root.docs ?? null,
      links: root.links ?? [],
      source: configSource,
    }),
  );

  // --- section hubs ---
  for (const s of sections) {
    const id = sectionNodeId(s.id);
    if (nodes.some((n) => n.id === id)) continue; // a duplicate section: V9 reports it
    const number = sectionNumber(s.id);
    nodes.push(
      node({
        id,
        kind: 'section',
        section: s.id,
        number,
        title: s.title,
        lead: s.lead,
        body: '',
        members: s.members,
        where: [],
        docs: s.docs ?? null,
        links: s.links ?? [],
        source: configSource,
      }),
    );
    add(id, ROOT_ID, 'part-of', `Section ${padNumber(number)} of ${sections.length}`);
  }

  // --- concepts ---
  for (const a of sorted(src.authored, (n) => n.id)) {
    const s = sectionOf.get(a.id);
    const where: Where[] = a.where.map((w) => ({ path: w.path, href: whereHref(w), why: w.why }));
    nodes.push(
      node({
        id: a.id,
        kind: 'concept',
        ...(s ? { section: s.id } : {}),
        title: a.title,
        lead: a.lead,
        summary: a.summary,
        body: a.body,
        ...(a.terms ? { terms: a.terms } : {}),
        where,
        docs: a.docs,
        links: a.links,
        ...(a.snippet ? { snippet: a.snippet } : {}),
        source: { label: 'Edit on GitHub', href: `${GITHUB}blob/main/docs/guide/nodes/${a.id}.md` },
      }),
    );
    if (s) {
      add(
        a.id,
        sectionNodeId(s.id),
        'part-of',
        `In section ${padNumber(sectionNumber(s.id))}, ${s.title}`,
      );
    }
    for (const r of a.related) {
      const [source, target] = ordered(a.id, r.to);
      add(source, target, 'relates', r.why);
    }
  }

  // --- section <-> section, derived from the concept links that cross them ---
  const relates = [...edges.values()];
  for (const link of sectionLinks(nodeIndex({ nodes }), relates)) {
    const pairs = link.edges.map(
      (e) => `${titleOf.get(e.source) ?? e.source} ↔ ${titleOf.get(e.target) ?? e.target}`,
    );
    const n = link.edges.length;
    addEdge({
      source: link.hubs[0],
      target: link.hubs[1],
      kind: 'connects',
      why: clip(`${n} concept ${n === 1 ? 'link' : 'links'}: ${pairs.join('; ')}`, 100),
      weight: n,
    });
  }

  // --- finish: sort, weight ---
  const edgeList = [...edges.values()].sort(
    (a, b) => cmp(a.source, b.source) || cmp(a.target, b.target) || cmp(a.kind, b.kind),
  );
  const degree = new Map<string, number>();
  for (const e of edgeList) {
    degree.set(e.source, (degree.get(e.source) ?? 0) + 1);
    degree.set(e.target, (degree.get(e.target) ?? 0) + 1);
  }
  const finished = sorted(nodes, (n) => n.id).map((n) => ({ ...n, weight: degree.get(n.id) ?? 0 }));
  return {
    version: 3,
    nodes: finished,
    edges: edgeList,
    tour: src.tour,
    bounds: { x: [0, 0], y: [0, 0], z: [0, 0] },
  };
}
