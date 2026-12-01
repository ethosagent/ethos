// V1–V15. Each check throws GuideValidationError naming the check, the node or step, and the fix.
// Nothing here trims or repairs: every node is curated (docs/guide/), so every breach fails
// `pnpm --filter docs generate:guide`.
import {
  GITHUB_PREFIX,
  type Graph,
  type GraphNode,
  GraphSchema,
  isReservedId,
  type NodeKind,
  SECTION_IDS,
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

export interface Check {
  id: string;
  run(graph: Graph, sources: GuideSources): void;
}

/** Edit these in this file (docs/scripts/guide/validate.ts). */
export const CAPS = { nodes: 40, edges: 120, degree: 30, concepts: 30 } as const;
/** The tour: a short walk, start here then each section in order. */
export const TOUR_STEPS = { min: 8, max: 12 } as const;
export const TOUR_MINUTES = { min: 2, max: 10 } as const;
const DOCS_REQUIRED: NodeKind[] = ['root', 'concept'];
const CONFIG = 'docs/guide/guide.config.yaml';

const squash = (t: string) => t.replace(/\s+/g, ' ').trim();
const stripFragment = (href: string) => href.split('#')[0] ?? href;
const inlineLinks = (text: string) => [...text.matchAll(/\]\(([^)]*)\)/g)].map((m) => m[1] ?? '');

function nodeHrefs(n: GraphNode): { where: string; href: string }[] {
  const out: { where: string; href: string }[] = [];
  if (n.docs) out.push({ where: 'docs', href: n.docs.href });
  for (const l of n.links) out.push({ where: 'links', href: l.href });
  if (n.source) out.push({ where: 'source', href: n.source.href });
  if (n.snippet) out.push({ where: 'snippet.from', href: n.snippet.from });
  for (const w of n.where) out.push({ where: 'where', href: w.href });
  for (const href of inlineLinks(n.body)) out.push({ where: 'body', href });
  for (const href of inlineLinks(n.lead)) out.push({ where: 'lead', href });
  for (const t of n.terms ?? []) {
    for (const href of inlineLinks(t.text)) out.push({ where: `term "${t.term}"`, href });
  }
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
      const titles = new Map<string, string>();
      for (const n of g.nodes) {
        if (seen.has(n.id)) throw new GuideValidationError('V2', `duplicate node id "${n.id}"`);
        seen.add(n.id);
        // Search, labels and the glossary match on titles: two nodes must not share one.
        const key = n.title.toLowerCase();
        const other = titles.get(key);
        if (other !== undefined) {
          throw new GuideValidationError(
            'V2',
            `nodes "${other}" and "${n.id}" share the title "${n.title}"; rename one`,
          );
        }
        titles.set(key, n.id);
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
              `edge ${label} names "${end}", which is not a node (fix \`related:\` in docs/guide/nodes/)`,
            );
        }
      }
      for (const n of g.nodes) {
        for (const t of n.terms ?? []) {
          if (t.see !== undefined && !ids.has(t.see)) {
            throw new GuideValidationError(
              'V3',
              `node "${n.id}" term "${t.term}" points at "${t.see}", which is not a node`,
            );
          }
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
            `node "${n.id}" (${n.kind}) has no edges; list it under a section in ${CONFIG}`,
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
      if (n < TOUR_STEPS.min || n > TOUR_STEPS.max) {
        throw new GuideValidationError(
          'V5',
          `the tour has ${n} steps; it needs ${TOUR_STEPS.min} to ${TOUR_STEPS.max} (docs/guide/tour.yaml)`,
        );
      }
      const m = tourWords(g, 0) / WORDS_PER_MINUTE;
      if (m < TOUR_MINUTES.min || m > TOUR_MINUTES.max) {
        throw new GuideValidationError(
          'V5',
          `the tour reads in ${m.toFixed(1)} minutes at ${WORDS_PER_MINUTE} wpm; it needs ${TOUR_MINUTES.min} to ${TOUR_MINUTES.max}`,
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
        for (const href of inlineLinks(st.text)) check(`tour step ${i + 1}`, 'text', href);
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
    run(g) {
      const at = 'docs/scripts/guide/validate.ts';
      if (g.nodes.length > CAPS.nodes) {
        throw new GuideValidationError(
          'V8',
          `nodes: ${g.nodes.length} exceeds the cap of ${CAPS.nodes} (CAPS.nodes in ${at})`,
        );
      }
      if (g.edges.length > CAPS.edges) {
        throw new GuideValidationError(
          'V8',
          `edges: ${g.edges.length} exceeds the cap of ${CAPS.edges} (CAPS.edges in ${at}); trim \`related:\` in docs/guide/nodes/`,
        );
      }
      const concepts = g.nodes.filter((n) => n.kind === 'concept').length;
      if (concepts > CAPS.concepts) {
        throw new GuideValidationError(
          'V8',
          `concept nodes: ${concepts} exceeds the cap of ${CAPS.concepts} (CAPS.concepts in ${at})`,
        );
      }
      const degree = new Map<string, number>();
      for (const e of g.edges) {
        degree.set(e.source, (degree.get(e.source) ?? 0) + 1);
        degree.set(e.target, (degree.get(e.target) ?? 0) + 1);
      }
      for (const [id, d] of [...degree.entries()].sort()) {
        if (d > CAPS.degree) {
          throw new GuideValidationError(
            'V8',
            `node "${id}" has ${d} links; the cap is ${CAPS.degree} (CAPS.degree in ${at}); trim its \`related:\` in docs/guide/nodes/`,
          );
        }
      }
    },
  },
  {
    id: 'V9',
    run(_g, s) {
      const seen = new Set<string>();
      for (const sec of s.config.sections) {
        if (seen.has(sec.id))
          throw new GuideValidationError('V9', `section "${sec.id}" appears twice in ${CONFIG}`);
        seen.add(sec.id);
      }
      for (const id of SECTION_IDS) {
        if (!seen.has(id))
          throw new GuideValidationError('V9', `section "${id}" is missing from ${CONFIG}`);
      }
      const concepts = new Set(s.authored.map((a) => a.id));
      const home = new Map<string, string>();
      for (const sec of s.config.sections) {
        if (sec.members.length === 0) {
          throw new GuideValidationError('V9', `section "${sec.id}" has no members in ${CONFIG}`);
        }
        for (const m of sec.members) {
          if (!concepts.has(m)) {
            throw new GuideValidationError(
              'V9',
              `section "${sec.id}" lists "${m}", which has no docs/guide/nodes/${m}.md`,
            );
          }
          const other = home.get(m);
          if (other !== undefined) {
            throw new GuideValidationError(
              'V9',
              `concept "${m}" is in two sections ("${other}" and "${sec.id}"); keep it in one`,
            );
          }
          home.set(m, sec.id);
        }
      }
      for (const a of s.authored) {
        if (!home.has(a.id)) {
          throw new GuideValidationError(
            'V9',
            `concept "${a.id}" is in no section; add it to a section's members in ${CONFIG}`,
          );
        }
        for (const w of a.where) {
          if (w.type === 'missing') {
            throw new GuideValidationError(
              'V9',
              `concept "${a.id}" where-path "${w.path}" does not exist in the repo (docs/guide/nodes/${a.id}.md)`,
            );
          }
        }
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
      // The glossary: terms are unique, and a term named like a node links to that node.
      const byTitle = new Map(g.nodes.map((n) => [n.title.toLowerCase(), n.id]));
      for (const n of g.nodes) {
        const seen = new Set<string>();
        for (const t of n.terms ?? []) {
          const key = t.term.toLowerCase();
          if (seen.has(key)) {
            throw new GuideValidationError('V15', `node "${n.id}" defines "${t.term}" twice`);
          }
          seen.add(key);
          const match = byTitle.get(key);
          if (match !== undefined && match !== n.id && t.see !== match) {
            throw new GuideValidationError(
              'V15',
              `node "${n.id}" term "${t.term}" has its own node; add \`see: ${match}\``,
            );
          }
        }
      }
    },
  },
];

/** Runs V1..V15 in order and throws on the first failure. */
export function validate(graph: Graph, sources: GuideSources): void {
  for (const c of CHECKS) c.run(graph, sources);
}
