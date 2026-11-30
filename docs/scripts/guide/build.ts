// Pure: sources -> Graph (unlaid-out: x, y, z are 0). No disk, no clock, no randomness.
// Every list is sorted before use, so the output does not depend on input order.
import {
  ACCENTS,
  DOC_KINDS,
  type EdgeKind,
  type Graph,
  type GraphEdge,
  type GraphNode,
  type Link,
  type NodeKind,
  type SnippetLang,
  type Tour,
} from '../../src/guide/schema';
import type { PageInfo } from './pages';

export const GITHUB = 'https://github.com/ethosagent/ethos/';
/** archcheck layers that get no node: tests are not architecture, app-entry is wiring detail. */
const DROPPED_LAYERS = new Set(['tests', 'app-entry']);

// ---------------------------------------------------------------------------
// Source types (collect.ts fills them from disk; tests build them by hand)
// ---------------------------------------------------------------------------

export interface PackageInfo {
  /** Repo-relative dir: `packages/core`, `packages/safety/redact`, `apps/ethos`, `extensions/tools-file`. */
  dir: string;
  name: string;
  version: string;
  description?: string;
  /** Runtime workspace dependencies, by npm name. */
  deps: string[];
}
export interface LayerInfo {
  layer: string;
  match: string[];
  mayImport: string[] | '*';
  statement: string;
}
export interface PersonalityInfo {
  id: string;
  name?: string;
  description?: string;
  model?: string;
  tools: string[];
}
export interface AuthoredEdge {
  to: string;
  kind: EdgeKind;
  why: string;
}
export interface AuthoredNodeInfo {
  id: string;
  title: string;
  summary: string;
  body: string;
  docs: Link | null;
  links: Link[];
  snippet?: { lang: SnippetLang; code: string; from: string };
  edges: AuthoredEdge[];
}
export interface ToolEntry {
  name: string;
  title?: string;
  summary: string;
  body?: string;
  docs: Link;
  source?: Link;
  snippet?: { lang: SnippetLang; code: string; from: string };
}
export interface GuideConfig {
  personalities: string[];
  /** Extension dir names (`tools-code`) that get their own node. */
  extensions: string[];
  tools: ToolEntry[];
  /** Docs routes (`/docs/getting-started/glossary`) that get a doc node. */
  docs: string[];
  /** The docs link every layer node carries (V12 needs one). */
  layerDocs?: Link;
  /** The docs link every personality node carries (V12 needs one). */
  personalityDocs?: Link;
  /** Docs link for a workspace node, keyed by repo-relative dir (`packages/wiring`). V6 checks the hrefs. */
  workspaceDocs?: Record<string, Link>;
}
export interface GuideSources {
  packages: PackageInfo[];
  layers: LayerInfo[];
  /** Every personality under data/, system ones included; `config.personalities` picks the shown ones. */
  personalities: PersonalityInfo[];
  pages: PageInfo[];
  authored: AuthoredNodeInfo[];
  tour: Tour;
  config: GuideConfig;
}

// ---------------------------------------------------------------------------
// Ids
// ---------------------------------------------------------------------------

function slug(s: string): string {
  return s
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

function hash6(s: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 0x01000193) >>> 0;
  return h.toString(16).padStart(8, '0').slice(0, 6);
}

/** `<prefix>-<slug>`, cut to the 48-char id limit with a stable hash so two long names never collide. */
function fitId(prefix: string, raw: string): string {
  const id = `${prefix}-${slug(raw)}`;
  return id.length <= 48 ? id : `${id.slice(0, 41)}-${hash6(raw)}`;
}

/** The generated id scheme. T3 uses it in `edges[].to`, tour steps and `highlight`. */
export const ids = {
  layer: (name: string) => fitId('layer', name),
  /** `packages/core` -> `pkg-core`, `packages/safety/redact` -> `pkg-safety-redact`, `apps/ethos` -> `app-ethos`. */
  workspace: (dir: string) =>
    fitId(
      dir.startsWith('apps/') ? 'app' : dir.startsWith('extensions/') ? 'ext' : 'pkg',
      dir.split('/').slice(1).join('-'),
    ),
  /** The one node that stands for every `packages/safety/*` package. */
  safety: 'pkg-safety',
  family: (prefix: string) => fitId('family', prefix),
  moreExtensions: 'more-extensions',
  personality: (id: string) => fitId('personality', id),
  tool: (name: string) => fitId('tool', name),
  doc: (route: string) => fitId('doc', route.replace(/^\/docs\/?/, '') || 'docs'),
};

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------

const cmp = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
const sorted = <T>(a: T[], key: (t: T) => string) => [...a].sort((x, y) => cmp(key(x), key(y)));
const tree = (path: string): Link['href'] => `${GITHUB}tree/main/${path}`;

/**
 * Cut on a word boundary and end with an ellipsis, so a clip never stops mid-word or leaves an
 * open code span. A single word longer than the limit is the only case that is cut hard.
 */
function clip(text: string, max: number): string {
  const t = text.trim().replace(/\s+/g, ' ');
  if (t.length <= max) return t;
  let cut = t.slice(0, max - 1);
  if (t[max - 1] !== ' ') {
    const space = cut.lastIndexOf(' ');
    if (space > 0) cut = cut.slice(0, space);
  }
  // An odd number of backticks means the cut is inside a code span: drop back to before it.
  if ((cut.match(/`/g) ?? []).length % 2 === 1) {
    const tick = cut.lastIndexOf('`');
    if (tick > 0) cut = cut.slice(0, tick);
  }
  cut = cut
    .trimEnd()
    .replace(/[,;:\-\u2013\u2014(]+$/, '')
    .trimEnd();
  return `${cut}\u2026`;
}

/** Capitalise a sentence that starts with a plain word; leave `@scope/name`, `a-b` and `a/b` alone. */
function capFirst(text: string): string {
  const t = text.trim();
  const first = t.split(/\s/)[0] ?? '';
  return /^[a-z][A-Za-z]*[,.:;]?$/.test(first) ? t.charAt(0).toUpperCase() + t.slice(1) : t;
}

function globToRegExp(glob: string): RegExp {
  let re = '';
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i] ?? '';
    if (c === '*' && glob[i + 1] === '*') {
      if (glob[i + 2] === '/') {
        re += '(?:.*/)?';
        i += 2;
      } else {
        re += '.*';
        i += 1;
      }
    } else if (c === '*') re += '[^/]*';
    else re += c.replace(/[.+?^${}()|[\]\\]/g, '\\$&');
  }
  return new RegExp(`^${re}$`);
}

function mayImportText(m: string[] | '*'): string {
  if (m === '*') return 'everything';
  if (m.length === 0) return 'nothing';
  const list = [...m];
  let out = list.join(', ');
  while (out.length > 60 && list.length > 1) {
    list.pop();
    out = `${list.join(', ')}, +${m.length - list.length} more`;
  }
  return out;
}

type Draft = Omit<GraphNode, 'x' | 'y' | 'z' | 'weight'>;

function node(d: Draft): GraphNode {
  return { ...d, x: 0, y: 0, z: 0, weight: 0 };
}

/** The body adds nothing when the whole text already fits in the summary, so it is left empty. */
function bodyFor(text: string, summaryMax: number, bodyMax: number): string {
  const t = text.trim().replace(/\s+/g, ' ');
  return t.length <= summaryMax ? '' : clip(text, bodyMax);
}

function plural(n: number, one: string, many: string): string {
  return `${n} ${n === 1 ? one : many}`;
}

// ---------------------------------------------------------------------------
// build
// ---------------------------------------------------------------------------

export function build(src: GuideSources): Graph {
  const cfg = src.config;
  const nodes: GraphNode[] = [];
  const edges = new Map<string, GraphEdge>();
  const addEdge = (source: string, target: string, kind: EdgeKind, why: string) => {
    if (source === target) return;
    const key = `${source}\u0000${target}\u0000${kind}`;
    if (!edges.has(key)) edges.set(key, { source, target, kind, why });
  };

  // --- authored concepts (first, so an authored edge's `why` wins over a generated twin) ---
  for (const a of sorted(src.authored, (n) => n.id)) {
    nodes.push(
      node({
        id: a.id,
        kind: 'concept',
        title: a.title,
        summary: a.summary,
        body: a.body,
        docs: a.docs,
        links: a.links,
        ...(a.snippet ? { snippet: a.snippet } : {}),
        source: { label: 'Edit on GitHub', href: tree(`docs/guide/nodes/${a.id}.md`) },
        meta: [],
        origin: 'authored',
      }),
    );
    for (const e of a.edges) {
      // `implements` and `explains` point at the concept; the author names the other end.
      if (e.kind === 'implements' || e.kind === 'explains') addEdge(e.to, a.id, e.kind, e.why);
      else if (e.kind === 'relates') {
        addEdge(
          ...(a.id < e.to ? ([a.id, e.to] as const) : ([e.to, a.id] as const)),
          e.kind,
          e.why,
        );
      } else addEdge(a.id, e.to, e.kind, e.why);
    }
  }

  // --- layers (which ones get a node is decided once the workspace is placed) ---
  const byLayer = new Map<string, LayerInfo>();
  for (const l of src.layers) {
    if (DROPPED_LAYERS.has(l.layer)) continue;
    const prev = byLayer.get(l.layer);
    if (!prev) byLayer.set(l.layer, { ...l, match: [...l.match] });
    else {
      prev.match.push(...l.match);
      prev.mayImport =
        prev.mayImport === '*' || l.mayImport === '*'
          ? '*'
          : [...new Set([...prev.mayImport, ...l.mayImport])];
    }
  }
  const keptLayers = [...byLayer.values()];
  /**
   * The most specific matching kept layer: longest literal prefix, then fewest wildcards, then
   * name. architecture.config.ts says narrow layers win, but graph.config.cjs does not keep that
   * order, so first match would put `packages/sqlite` in `support` instead of `vendored`.
   */
  const layerOf = (dir: string): { layer: string; glob: string } | undefined => {
    const probe = `${dir}/src/index.ts`;
    let best: { layer: string; glob: string; prefix: number; wild: number } | undefined;
    for (const l of keptLayers) {
      for (const glob of l.match) {
        if (!globToRegExp(glob).test(probe)) continue;
        const star = glob.indexOf('*');
        const prefix = star === -1 ? glob.length : star;
        const wild = (glob.match(/\*+/g) ?? []).length;
        const better =
          !best ||
          prefix > best.prefix ||
          (prefix === best.prefix &&
            (wild < best.wild || (wild === best.wild && l.layer < best.layer)));
        if (better) best = { layer: l.layer, glob, prefix, wild };
      }
    }
    return best ? { layer: best.layer, glob: best.glob } : undefined;
  };

  // --- workspace: packages, apps, extensions ---
  const workspace = sorted(src.packages, (p) => p.dir);
  const SAFETY_DIR = 'packages/safety/';
  const isSafety = (p: PackageInfo) => p.dir.startsWith(SAFETY_DIR);
  const safetyMembers = workspace.filter(isSafety);
  const extDirs = workspace.filter((p) => p.dir.startsWith('extensions/'));
  const prefixOf = (p: PackageInfo) => p.dir.slice('extensions/'.length).split('-')[0] ?? '';
  const groups = new Map<string, PackageInfo[]>();
  for (const p of extDirs) groups.set(prefixOf(p), [...(groups.get(prefixOf(p)) ?? []), p]);
  const allow = new Set(cfg.extensions);
  const own = (p: PackageInfo) => allow.has(p.dir.slice('extensions/'.length));
  const isFamily = (prefix: string) => (groups.get(prefix)?.length ?? 0) >= 3;
  const folded = extDirs.filter((p) => !own(p) && !isFamily(prefixOf(p)));

  /** The node id that stands for a workspace package once folding is applied. */
  const unitOf = new Map<string, string>(); // npm name -> node id
  for (const p of workspace) {
    if (isSafety(p)) unitOf.set(p.name, ids.safety);
    else if (!p.dir.startsWith('extensions/')) unitOf.set(p.name, ids.workspace(p.dir));
    else if (own(p)) unitOf.set(p.name, ids.workspace(p.dir));
    else if (isFamily(prefixOf(p))) unitOf.set(p.name, ids.family(prefixOf(p)));
    else unitOf.set(p.name, ids.moreExtensions);
  }

  // Each shown unit lifts the layers of its members: layer name -> the glob that matched first.
  // A family lifts all of its members, including the ones that also have a node of their own.
  const unitLayers = new Map<string, Map<string, string>>();
  for (const p of workspace) {
    const l = layerOf(p.dir);
    if (!l) continue;
    const units = [unitOf.get(p.name)];
    if (p.dir.startsWith('extensions/') && isFamily(prefixOf(p)))
      units.push(ids.family(prefixOf(p)));
    for (const unit of units) {
      if (!unit) continue;
      const mine = unitLayers.get(unit) ?? new Map<string, string>();
      if (!mine.has(l.layer)) mine.set(l.layer, l.glob);
      unitLayers.set(unit, mine);
    }
  }
  const grouped = new Set([
    ids.safety,
    ids.moreExtensions,
    ...[...groups.keys()].filter(isFamily).map(ids.family),
  ]);
  const layersOf = (unit: string) => [...(unitLayers.get(unit)?.keys() ?? [])].sort(cmp);
  for (const [unit, mine] of unitLayers) {
    const single = !grouped.has(unit);
    for (const [layer, glob] of mine) {
      addEdge(
        unit,
        ids.layer(layer),
        'in-layer',
        single ? `matched archcheck glob \`${glob}\`` : `members match archcheck glob \`${glob}\``,
      );
    }
  }

  // A layer with no member has no in-layer edge, so it gets no node (V4 would fail on it).
  const usedLayers = new Set([...unitLayers.values()].flatMap((m) => [...m.keys()]));
  for (const l of sorted(keptLayers, (x) => x.layer)) {
    if (!usedLayers.has(l.layer)) continue;
    const statement = capFirst(l.statement);
    nodes.push(
      node({
        id: ids.layer(l.layer),
        kind: 'layer',
        title: l.layer.charAt(0).toUpperCase() + l.layer.slice(1).replaceAll('-', ' '),
        subtitle: l.layer,
        summary: clip(statement, 160),
        body: bodyFor(statement, 160, 1200),
        docs: cfg.layerDocs ?? null,
        links: [],
        source: {
          label: 'View source on GitHub',
          href: `${GITHUB}blob/main/architecture.config.ts`,
        },
        meta: [{ label: 'May import', value: mayImportText(l.mayImport) }],
        origin: 'generated',
      }),
    );
  }

  for (const p of workspace) {
    const isExt = p.dir.startsWith('extensions/');
    if ((isExt && !own(p)) || isSafety(p)) continue;
    const kind: NodeKind = p.dir.startsWith('apps/') ? 'app' : isExt ? 'extension' : 'package';
    const id = ids.workspace(p.dir);
    const layer = layerOf(p.dir);
    const description = p.description?.trim() || `Workspace package in \`${p.dir}\`.`;
    nodes.push(
      node({
        id,
        kind,
        title: p.dir.split('/').slice(1).join('-'),
        subtitle: p.name,
        summary: clip(description, 160),
        body: bodyFor(description, 160, 1200),
        docs: cfg.workspaceDocs?.[p.dir] ?? null,
        links: [],
        source: { label: 'View source on GitHub', href: tree(p.dir) },
        meta: [
          ...(p.version === '0.0.0' ? [] : [{ label: 'Version', value: p.version }]),
          ...(layer ? [{ label: 'Layer', value: layer.layer }] : []),
          { label: 'Dir', value: p.dir },
        ],
        origin: 'generated',
      }),
    );
    if (isExt && isFamily(prefixOf(p))) {
      addEdge(
        id,
        ids.family(prefixOf(p)),
        'member-of',
        `directory prefix \`${prefixOf(p)}-\` under extensions/`,
      );
    }
  }

  const memberList = (names: string[]): string => {
    const lines: string[] = [];
    let used = 0;
    for (const [i, n] of names.entries()) {
      const line = `- \`${n}\``;
      if (used + line.length + 1 > 1100) {
        lines.push(`- …and ${names.length - i} more`);
        break;
      }
      lines.push(line);
      used += line.length + 1;
    }
    return lines.join('\n');
  };
  const extNames = (members: PackageInfo[]) =>
    members.map((m) => m.dir.slice('extensions/'.length));
  if (safetyMembers.length > 0) {
    nodes.push(
      node({
        id: ids.safety,
        kind: 'package',
        title: `safety-* (${safetyMembers.length})`,
        subtitle: 'packages/safety/*',
        summary: `${safetyMembers.length} security packages share \`packages/safety/\`.`,
        body: memberList(safetyMembers.map((m) => m.dir.slice(SAFETY_DIR.length))),
        docs: null,
        links: [],
        source: { label: 'View source on GitHub', href: tree('packages/safety') },
        meta: [
          { label: 'Members', value: String(safetyMembers.length) },
          ...(layersOf(ids.safety).length > 0
            ? [{ label: 'Layer', value: layersOf(ids.safety).join(', ') }]
            : []),
          { label: 'Dir', value: 'packages/safety/*' },
        ],
        origin: 'generated',
      }),
    );
  }
  for (const [prefix, members] of [...groups.entries()].sort((a, b) => cmp(a[0], b[0]))) {
    if (members.length < 3) continue;
    nodes.push(
      node({
        id: ids.family(prefix),
        kind: 'extension-family',
        title: `${prefix}-* (${members.length})`,
        subtitle: `extensions/${prefix}-*`,
        summary: `${members.length} extensions share the \`${prefix}-\` prefix.`,
        body: memberList(extNames(members)),
        docs: null,
        links: [],
        source: { label: 'View source on GitHub', href: tree('extensions') },
        meta: [{ label: 'Members', value: String(members.length) }],
        origin: 'generated',
      }),
    );
  }
  if (folded.length > 0) {
    nodes.push(
      node({
        id: ids.moreExtensions,
        kind: 'extension-family',
        title: `more extensions (${folded.length})`,
        subtitle: 'extensions/',
        summary: `${folded.length} extensions that have no family and no node of their own.`,
        body: memberList(extNames(folded)),
        docs: null,
        links: [],
        source: { label: 'View source on GitHub', href: tree('extensions') },
        meta: [{ label: 'Members', value: String(folded.length) }],
        origin: 'generated',
      }),
    );
  }

  // --- dependency edges, lifted to the shown node ---
  for (const p of workspace) {
    const from = unitOf.get(p.name);
    if (!from) continue;
    for (const dep of p.deps) {
      const to = unitOf.get(dep);
      if (!to || to === ids.workspace('packages/types')) continue;
      addEdge(from, to, 'depends-on', `workspace dependency in \`${p.dir}/package.json\``);
    }
  }

  // --- tools ---
  const shownPersonalities = sorted(
    src.personalities.filter((p) => cfg.personalities.includes(p.id)),
    (p) => p.id,
  );
  for (const t of sorted(cfg.tools, (x) => x.name)) {
    const users = shownPersonalities.filter((p) => p.tools.includes(t.name));
    nodes.push(
      node({
        id: ids.tool(t.name),
        kind: 'tool',
        title: t.title ?? t.name,
        subtitle: t.name,
        summary: t.summary,
        body: t.body ?? '',
        docs: t.docs,
        links: [],
        ...(t.snippet ? { snippet: t.snippet } : {}),
        ...(t.source ? { source: t.source } : {}),
        meta: [{ label: 'Used by', value: plural(users.length, 'personality', 'personalities') }],
        origin: 'generated',
      }),
    );
  }
  const toolNames = new Set(cfg.tools.map((t) => t.name));

  // --- personalities ---
  for (const p of shownPersonalities) {
    const title = p.name ?? p.id;
    nodes.push(
      node({
        id: ids.personality(p.id),
        kind: 'personality',
        title,
        ...(p.model ? { subtitle: p.model } : {}),
        summary: clip(p.description ?? `${title} personality.`, 160),
        body:
          p.tools.length > 0 ? `Toolset:\n\n${p.tools.map((t) => `- \`${t}\``).join('\n')}` : '',
        docs: cfg.personalityDocs ?? null,
        links: [],
        source: {
          label: 'View source on GitHub',
          href: tree(`extensions/personalities/data/${p.id}`),
        },
        meta: [
          ...(p.model ? [{ label: 'Model', value: p.model }] : []),
          { label: 'Tools', value: String(p.tools.length) },
        ],
        ...(ACCENTS.find((a) => a === p.id) ? { accent: ACCENTS.find((a) => a === p.id) } : {}),
        origin: 'generated',
      }),
    );
    for (const t of p.tools) {
      if (toolNames.has(t))
        addEdge(ids.personality(p.id), ids.tool(t), 'uses-tool', 'listed in `toolset.yaml`');
    }
  }

  // --- docs pages ---
  const docNodes: { id: string; route: string }[] = [];
  for (const route of [...new Set(cfg.docs)].sort(cmp)) {
    const page = src.pages.find((p) => p.route === route);
    if (!page) continue; // V9 reports it
    const id = ids.doc(route);
    docNodes.push({ id, route });
    nodes.push(
      node({
        id,
        kind: 'doc',
        title: clip(page.title, 60),
        subtitle: route,
        summary: clip(page.description || page.title, 160),
        body: '',
        docs: { label: clip(page.title, 40), href: route },
        links: [],
        source: { label: 'Edit on GitHub', href: tree(`docs/content/${page.relPath}`) },
        meta: [
          ...(page.kind ? [{ label: 'Kind', value: page.kind }] : []),
          { label: 'Section', value: page.section },
        ],
        ...(DOC_KINDS.find((k) => k === page.kind)
          ? { docKind: DOC_KINDS.find((k) => k === page.kind) }
          : {}),
        origin: 'generated',
      }),
    );
  }
  // doc -> any node whose docs link points at the page
  for (const d of docNodes) {
    for (const n of nodes) {
      if (n.id === d.id) continue;
      const hrefs = [n.docs?.href, ...n.links.map((l) => l.href)];
      if (hrefs.some((h) => h !== undefined && h.split('#')[0] === d.route)) {
        addEdge(d.id, n.id, 'explains', "linked from the node's docs links");
      }
    }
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
    version: 2,
    nodes: finished,
    edges: edgeList,
    tour: src.tour,
    bounds: { x: [0, 0], y: [0, 0], z: [0, 0] },
  };
}
