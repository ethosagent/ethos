// V1–V15. Each check throws GuideValidationError naming the check, the node or step, and the fix.
// Nothing here trims or repairs. A breach by CURATED input (concepts, allowlisted tools, docs,
// personalities and extensions, the tour) fails the build. A breach by GENERATED nodes (packages,
// apps, layers, families) is a warning: the monorepo grows without asking the guide, so those caps
// must not fail core CI (plan D4). Warnings are returned, printed once by generate-guide.ts.
import {
  GITHUB_PREFIX,
  type Graph,
  type GraphNode,
  GraphSchema,
  isReservedId,
  type NodeKind,
} from '../../src/guide/schema';
import { tourWords, WORDS_PER_MINUTE } from '../../src/guide/tour';
import type { GuideSources } from './build';

export class GuideValidationError extends Error {
  readonly check: string;
  constructor(check: string, message: string) {
    super(`[${check}] ${message}`);
    this.name = 'GuideValidationError';
    this.check = check;
  }
}

/** Collects a non-fatal finding. Every message names the file and constant to change. */
export type Warn = (message: string) => void;

export interface Check {
  id: string;
  run(graph: Graph, sources: GuideSources, warn?: Warn): void;
}

/** Kinds the generator derives from the workspace; their caps warn instead of throwing. */
const GENERATED_KINDS: readonly NodeKind[] = ['package', 'app', 'layer', 'extension-family'];

/** Edit these in this file (docs/scripts/guide/validate.ts). */
const CAPS = { nodes: 160, edges: 400, degree: 30 } as const;
/** Per-source caps from D4. */
const KIND_CAPS: {
  label: string;
  kinds: NodeKind[];
  cap: number;
  trim: string;
  /** Generated from the workspace: a breach warns (see GENERATED_KINDS). */
  generated?: true;
}[] = [
  { label: 'layer', kinds: ['layer'], cap: 12, trim: 'archcheck layers' },
  {
    label: 'package and app',
    kinds: ['package', 'app'],
    cap: 40,
    trim: 'workspace packages',
    generated: true,
  },
  {
    label: 'extension and family',
    kinds: ['extension', 'extension-family'],
    cap: 30,
    trim: 'guide.config.yaml extensions:',
  },
  {
    label: 'personality',
    kinds: ['personality'],
    cap: 3,
    trim: 'guide.config.yaml personalities:',
  },
  { label: 'tool', kinds: ['tool'], cap: 12, trim: 'guide.config.yaml tools:' },
  { label: 'doc', kinds: ['doc'], cap: 40, trim: 'guide.config.yaml docs:' },
  { label: 'concept', kinds: ['concept'], cap: 25, trim: 'docs/guide/nodes/' },
];
const DEP_EDGE_CAP = 250;
const DOCS_REQUIRED: NodeKind[] = ['concept', 'personality', 'layer', 'tool', 'doc'];

/** build.ts falls back to this when a package.json has no description. */
const PLACEHOLDER_SUMMARY = 'Workspace package in';

const squash = (t: string) => t.replace(/\s+/g, ' ').trim();
const stripFragment = (href: string) => href.split('#')[0] ?? href;

function nodeHrefs(n: GraphNode): { where: string; href: string }[] {
  const out: { where: string; href: string }[] = [];
  if (n.docs) out.push({ where: 'docs', href: n.docs.href });
  for (const l of n.links) out.push({ where: 'links', href: l.href });
  if (n.source) out.push({ where: 'source', href: n.source.href });
  if (n.snippet) out.push({ where: 'snippet.from', href: n.snippet.from });
  for (const m of n.body.matchAll(/\]\(([^)]*)\)/g)) out.push({ where: 'body', href: m[1] ?? '' });
  return out;
}

export const CHECKS: Check[] = [
  {
    id: 'V1',
    run(g) {
      const r = GraphSchema.safeParse(g);
      if (r.success) return;
      const lines = r.error.issues.slice(0, 8).map((i) => {
        const path = i.path.map(String);
        const owner = path[0] === 'nodes' ? g.nodes[Number(path[1])]?.id : undefined;
        return `${owner ? `node "${owner}" ` : ''}${path.join('.')}: ${i.message}`;
      });
      throw new GuideValidationError('V1', `the graph fails GraphSchema:\n  ${lines.join('\n  ')}`);
    },
  },
  {
    id: 'V2',
    run(g) {
      const seen = new Set<string>();
      for (const n of g.nodes) {
        if (seen.has(n.id)) throw new GuideValidationError('V2', `duplicate node id "${n.id}"`);
        seen.add(n.id);
      }
    },
  },
  {
    id: 'V3',
    run(g) {
      const ids = new Set(g.nodes.map((n) => n.id));
      for (const e of g.edges) {
        const label = `${e.source} -${e.kind}-> ${e.target}`;
        if (e.source === e.target) throw new GuideValidationError('V3', `self-loop: ${label}`);
        for (const end of [e.source, e.target]) {
          if (!ids.has(end))
            throw new GuideValidationError(
              'V3',
              `edge ${label} names "${end}", which is not a node`,
            );
        }
      }
    },
  },
  {
    id: 'V4',
    run(g) {
      const linked = new Set(g.edges.flatMap((e) => [e.source, e.target]));
      for (const n of g.nodes) {
        if (!linked.has(n.id)) {
          throw new GuideValidationError(
            'V4',
            `node "${n.id}" (${n.kind}) has no edges; link it from a concept or drop it from the allowlist`,
          );
        }
      }
    },
  },
  {
    id: 'V5',
    run(g) {
      const ids = new Set(g.nodes.map((n) => n.id));
      const chapters = new Set(g.tour.chapters.map((c) => c.id));
      for (const [i, s] of g.tour.steps.entries()) {
        const at = `tour step ${i + 1} ("${s.title}")`;
        if (!ids.has(s.node))
          throw new GuideValidationError(
            'V5',
            `${at} names node "${s.node}", which does not exist`,
          );
        for (const h of s.highlight ?? []) {
          if (!ids.has(h))
            throw new GuideValidationError('V5', `${at} highlights "${h}", which does not exist`);
        }
        if (!chapters.has(s.chapter))
          throw new GuideValidationError(
            'V5',
            `${at} names chapter "${s.chapter}", which is not in tour.yaml chapters`,
          );
      }
      const n = g.tour.steps.length;
      if (n < 20 || n > 30) {
        throw new GuideValidationError(
          'V5',
          `the tour has ${n} steps; it needs 20 to 30 (docs/guide/tour.yaml)`,
        );
      }
      const m = tourWords(g, 0) / WORDS_PER_MINUTE;
      if (m < 12 || m > 18) {
        throw new GuideValidationError(
          'V5',
          `the tour reads in ${m.toFixed(1)} minutes at ${WORDS_PER_MINUTE} wpm; it needs 12 to 18`,
        );
      }
    },
  },
  {
    id: 'V6',
    run(g, s) {
      const routes = new Set(s.pages.map((p) => p.route));
      const check = (owner: string, where: string, href: string) => {
        if (href.startsWith('/docs')) {
          if (!routes.has(stripFragment(href))) {
            throw new GuideValidationError(
              'V6',
              `${owner} ${where} links to ${href}, which is not a docs route`,
            );
          }
        } else if (!(href.startsWith(GITHUB_PREFIX) && href.length > GITHUB_PREFIX.length)) {
          throw new GuideValidationError(
            'V6',
            `${owner} ${where} href "${href}" must be a /docs route or start with ${GITHUB_PREFIX}`,
          );
        }
      };
      for (const n of g.nodes)
        for (const h of nodeHrefs(n)) check(`node "${n.id}"`, h.where, h.href);
      for (const [i, st] of g.tour.steps.entries()) {
        for (const m of st.text.matchAll(/\]\(([^)]*)\)/g))
          check(`tour step ${i + 1}`, 'text', m[1] ?? '');
      }
    },
  },
  {
    id: 'V7',
    run(g) {
      for (const n of g.nodes) {
        if (isReservedId(n.id))
          throw new GuideValidationError('V7', `node id "${n.id}" is reserved (page anchor)`);
      }
    },
  },
  {
    id: 'V8',
    run(g, _s, warn = () => undefined) {
      if (g.nodes.length > CAPS.nodes) {
        throw new GuideValidationError(
          'V8',
          `nodes: ${g.nodes.length} exceeds the cap of ${CAPS.nodes} (CAPS.nodes in docs/scripts/guide/validate.ts); trim an allowlist in docs/guide/guide.config.yaml`,
        );
      }
      if (g.edges.length > CAPS.edges) {
        throw new GuideValidationError(
          'V8',
          `edges: ${g.edges.length} exceeds the cap of ${CAPS.edges} (CAPS.edges in docs/scripts/guide/validate.ts); trim an allowlist or authored edges`,
        );
      }
      const kindOf = new Map(g.nodes.map((n) => [n.id, n.kind]));
      const degree = new Map<string, number>();
      for (const e of g.edges) {
        degree.set(e.source, (degree.get(e.source) ?? 0) + 1);
        degree.set(e.target, (degree.get(e.target) ?? 0) + 1);
      }
      for (const [id, d] of [...degree.entries()].sort()) {
        if (d <= CAPS.degree) continue;
        const kind = kindOf.get(id);
        if (kind !== undefined && GENERATED_KINDS.includes(kind)) {
          warn(
            `${id} ${d} links (cap ${CAPS.degree}; CAPS.degree in docs/scripts/guide/validate.ts; the panel shows 12 rows and "show more")`,
          );
          continue;
        }
        throw new GuideValidationError(
          'V8',
          `node "${id}" has ${d} links; the cap is ${CAPS.degree} (CAPS.degree in docs/scripts/guide/validate.ts); trim its authored edges in docs/guide/nodes/ or guide.config.yaml`,
        );
      }
      for (const c of KIND_CAPS) {
        const count = g.nodes.filter((n) => c.kinds.includes(n.kind)).length;
        if (count <= c.cap) continue;
        if (c.generated) {
          warn(
            `${c.label} nodes ${count} (cap ${c.cap}; KIND_CAPS in docs/scripts/guide/validate.ts)`,
          );
          continue;
        }
        throw new GuideValidationError(
          'V8',
          `${c.label} nodes: ${count} exceeds the cap of ${c.cap} (KIND_CAPS in docs/scripts/guide/validate.ts); trim ${c.trim}`,
        );
      }
      const deps = g.edges.filter((e) => e.kind === 'depends-on').length;
      if (deps > DEP_EDGE_CAP) {
        throw new GuideValidationError(
          'V8',
          `depends-on edges: ${deps} exceeds the cap of ${DEP_EDGE_CAP} (DEP_EDGE_CAP in docs/scripts/guide/validate.ts)`,
        );
      }
    },
  },
  {
    id: 'V9',
    run(_g, s) {
      const dirs = new Set(s.packages.map((p) => p.dir));
      for (const e of s.config.extensions) {
        if (!dirs.has(`extensions/${e}`))
          throw new GuideValidationError(
            'V9',
            `allowlisted extension "${e}" has no extensions/${e}/package.json`,
          );
      }
      const known = new Set(s.personalities.map((p) => p.id));
      for (const p of s.config.personalities) {
        if (!known.has(p))
          throw new GuideValidationError(
            'V9',
            `allowlisted personality "${p}" has no extensions/personalities/data/${p}/`,
          );
      }
      const inToolset = new Set(s.personalities.flatMap((p) => p.tools));
      for (const t of s.config.tools) {
        if (!inToolset.has(t.name))
          throw new GuideValidationError(
            'V9',
            `allowlisted tool "${t.name}" is in no personality toolset.yaml`,
          );
      }
      const routes = new Set(s.pages.map((p) => p.route));
      for (const d of s.config.docs) {
        if (!routes.has(d))
          throw new GuideValidationError(
            'V9',
            `allowlisted doc "${d}" is not a page under docs/content`,
          );
      }
    },
  },
  {
    id: 'V10',
    run(g) {
      for (let i = 1; i < g.nodes.length; i++) {
        const a = g.nodes[i - 1]?.id ?? '';
        const b = g.nodes[i]?.id ?? '';
        if (a > b)
          throw new GuideValidationError(
            'V10',
            `nodes are not sorted by id: "${a}" comes before "${b}"`,
          );
      }
      const key = (e: Graph['edges'][number]) => `${e.source}\u0000${e.target}\u0000${e.kind}`;
      for (let i = 1; i < g.edges.length; i++) {
        const a = g.edges[i - 1];
        const b = g.edges[i];
        if (a && b && key(a) > key(b)) {
          throw new GuideValidationError(
            'V10',
            `edges are not sorted by (source, target, kind): ${a.source}->${a.target} before ${b.source}->${b.target}`,
          );
        }
      }
    },
  },
  {
    id: 'V11',
    run(g, s) {
      const raw = new Map(s.pages.map((p) => [p.route, squash(p.raw)]));
      for (const n of g.nodes) {
        if (!n.snippet) continue;
        const page = raw.get(stripFragment(n.snippet.from));
        if (page === undefined) continue; // V6 reports a missing page
        if (!page.includes(squash(n.snippet.code))) {
          throw new GuideValidationError(
            'V11',
            `node "${n.id}" snippet is not verbatim in ${n.snippet.from}`,
          );
        }
      }
    },
  },
  {
    id: 'V12',
    run(g) {
      for (const n of g.nodes) {
        if (DOCS_REQUIRED.includes(n.kind) && n.docs === null) {
          throw new GuideValidationError(
            'V12',
            `${n.kind} node "${n.id}" has docs: null; give it a docs link`,
          );
        }
        if (n.docs === null && n.source === undefined) {
          throw new GuideValidationError('V12', `node "${n.id}" has neither docs nor source`);
        }
      }
    },
  },
  {
    id: 'V13',
    run(g) {
      for (const e of g.edges) {
        if (e.why.trim() === '') {
          throw new GuideValidationError(
            'V13',
            `edge ${e.source} -${e.kind}-> ${e.target} has an empty why`,
          );
        }
      }
    },
  },
  {
    id: 'V14',
    run(g) {
      const { chapters, steps } = g.tour;
      if (chapters.length < 3 || chapters.length > 5) {
        throw new GuideValidationError(
          'V14',
          `the tour has ${chapters.length} chapters; it needs 3 to 5`,
        );
      }
      const order = new Map<string, number>();
      for (const [i, c] of chapters.entries()) {
        if (order.has(c.id))
          throw new GuideValidationError('V14', `duplicate chapter id "${c.id}"`);
        order.set(c.id, i);
      }
      let last = -1;
      for (const [i, s] of steps.entries()) {
        const at = order.get(s.chapter);
        if (at === undefined) continue; // V5 reports it
        if (at < last) {
          throw new GuideValidationError(
            'V14',
            `tour step ${i + 1} is in chapter "${s.chapter}" after a later chapter; group steps in chapter order`,
          );
        }
        last = at;
      }
      for (const c of chapters) {
        if (!steps.some((s) => s.chapter === c.id)) {
          throw new GuideValidationError('V14', `chapter "${c.id}" has no steps`);
        }
      }
    },
  },
  {
    id: 'V15',
    run(g) {
      // Runs in the docs build only (generate-guide.ts); no root test generates the real repo.
      for (const n of g.nodes) {
        if (!(n.kind === 'package' || n.kind === 'app' || n.kind === 'extension')) continue;
        if (n.summary.startsWith(PLACEHOLDER_SUMMARY)) {
          const dir = n.meta.find((m) => m.label === 'Dir')?.value;
          throw new GuideValidationError(
            'V15',
            `${n.kind} node "${n.id}" has the placeholder summary "${n.summary}"; edit ${dir ? `${dir}/package.json` : 'its package.json'} and add a "description" field (one plain sentence, 160 characters or fewer)`,
          );
        }
      }
    },
  },
];

/** Runs V1..V15 in order and throws on the first failure. Returns the non-fatal warnings. */
export function validate(graph: Graph, sources: GuideSources): string[] {
  const warnings: string[] = [];
  for (const c of CHECKS) c.run(graph, sources, (m) => warnings.push(m));
  return warnings;
}
