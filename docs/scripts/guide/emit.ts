// Graph -> the two gitignored artifacts: src/guide/generated/graph.ts and static/guide.md.
import { mkdirSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { SITE_URL } from '../../site';
import { isHub } from '../../src/guide/kinds';
import { connections, panelNeighbours } from '../../src/guide/panel-model';
import type { Graph, GraphNode } from '../../src/guide/schema';
import {
  badgeLabel,
  displayTitle,
  membersLabel,
  membersOf,
  nodeIndex,
  rootNode,
  sectionGroups,
} from '../../src/guide/sections';

/** A typed literal, no `as`: the compiler checks it against the schema's inferred type. */
export function emitGraphTs(graph: Graph): string {
  return `import type { Graph } from '../schema';\nexport const GRAPH: Graph = ${JSON.stringify(graph, null, 2)};\n`;
}

/** Temp file + rename, so a reader never sees half a file. */
export function writeAtomic(path: string, text: string): void {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, text);
  renameSync(tmp, path);
}

const url = (href: string) => (href.startsWith('/') ? `${SITE_URL}${href}` : href);

function nodeSection(graph: Graph, n: GraphNode, level: '##' | '###'): string[] {
  const byId = nodeIndex(graph);
  const out: string[] = [`${level} ${displayTitle(n)}`, ''];
  out.push(`${badgeLabel(n, graph)} · id \`${n.id}\``, '');
  out.push(n.lead, '');
  if (n.summary) out.push(n.summary, '');
  if (n.body.trim()) out.push(n.body.trim(), '');
  const members = isHub(n.kind) ? membersOf(byId, n) : [];
  if (members.length > 0) {
    out.push(`${membersLabel(n.kind)}:`, '');
    for (const m of members) out.push(`- ${displayTitle(m)}: ${m.lead}`);
    out.push('');
  }
  const linked = connections(graph, n.id, byId);
  if (linked.length > 0) {
    out.push('Connected sections:', '');
    for (const c of linked) {
      out.push(
        `- ${c.section.title}: ${c.links.map((l) => `${l.from.title} \u2194 ${l.to.title} (${l.why})`).join('; ')}`,
      );
    }
    out.push('');
  }
  for (const t of n.terms ?? []) out.push(`- **${t.term}**: ${t.text}`);
  if ((n.terms ?? []).length > 0) out.push('');
  if (n.snippet) {
    out.push(`\`\`\`${n.snippet.lang}`, n.snippet.code, '```', `From: ${url(n.snippet.from)}`, '');
  }
  for (const g of panelNeighbours(graph, n.id, new Set(), Infinity)) {
    out.push(`${g.label}:`, '');
    for (const r of g.rows) out.push(`- ${r.node.title}: ${r.edge.why}`);
    out.push('');
  }
  if (n.where.length > 0) {
    out.push('Where it lives:', '');
    for (const w of n.where) out.push(`- [\`${w.path}\`](${w.href}): ${w.why}`);
    out.push('');
  }
  const more = [...(n.docs ? [n.docs] : []), ...n.links];
  if (more.length > 0) {
    out.push('Read more:', '');
    for (const l of more) out.push(`- [${l.label}](${url(l.href)})`);
    out.push('');
  }
  return out;
}

export function emitGuideMd(graph: Graph): string {
  const byId = nodeIndex(graph);
  const out: string[] = [
    '# The Ethos map',
    '',
    `The Ethos map at ${SITE_URL}/guide shows Ethos as seven coloured sections around one centre, with the ideas inside each section and a glossary. This file is the same content as plain text: ${graph.nodes.length} nodes and ${graph.edges.length} links.`,
    '',
  ];
  const root = rootNode(graph);
  if (root) out.push(...nodeSection(graph, root, '##'));
  out.push('## Tour', '');
  for (const c of graph.tour.chapters) {
    out.push(`### ${c.title}`, '');
    for (const [i, s] of graph.tour.steps.entries()) {
      if (s.chapter !== c.id) continue;
      out.push(
        `#### Step ${i + 1}: ${s.title}`,
        '',
        `Node: ${byId.get(s.node)?.title ?? s.node}`,
        '',
        s.text.trim(),
        '',
      );
    }
  }
  for (const g of sectionGroups(graph)) {
    out.push(...nodeSection(graph, g.hub, '##'));
    for (const m of g.members) out.push(...nodeSection(graph, m, '###'));
  }
  return `${out
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trimEnd()}\n`;
}
