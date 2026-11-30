// Graph -> the two gitignored artifacts: src/guide/generated/graph.ts and static/guide.md.
import { mkdirSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { groupNeighbours } from '../../src/guide/neighbours';
import { type Graph, type GraphNode, KIND_STYLE, type NodeKind } from '../../src/guide/schema';

const SITE_URL = 'https://ethosagent.ai';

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

const SECTIONS: { title: string; kinds: NodeKind[] }[] = [
  { title: 'Concepts', kinds: ['concept'] },
  { title: 'Personalities', kinds: ['personality'] },
  { title: 'Layers', kinds: ['layer'] },
  { title: 'Packages', kinds: ['package'] },
  { title: 'Apps', kinds: ['app'] },
  { title: 'Extensions', kinds: ['extension', 'extension-family'] },
  { title: 'Tools', kinds: ['tool'] },
  { title: 'Docs pages', kinds: ['doc'] },
];

/** Every neighbour group of `n`, uncapped, in the panel's fixed order (one grouper: neighbours.ts). */
function neighbours(graph: Graph, n: GraphNode): string[] {
  const out: string[] = [];
  for (const g of groupNeighbours(graph, n.id, new Set(), Infinity)) {
    out.push(`#### ${g.label} (${g.count})`, '');
    for (const r of g.rows) {
      out.push(`- ${r.node.title} (${KIND_STYLE[r.node.kind].label}): ${r.edge.why}`);
    }
    out.push('');
  }
  return out;
}

function nodeSection(graph: Graph, n: GraphNode): string[] {
  const out: string[] = [`### ${n.title}`, ''];
  out.push(
    `${KIND_STYLE[n.kind].label}${n.subtitle ? ` · ${n.subtitle}` : ''} · id \`${n.id}\``,
    '',
  );
  out.push(n.summary, '');
  if (n.body.trim()) out.push(n.body.trim(), '');
  if (n.meta.length > 0) out.push(...n.meta.map((m) => `- ${m.label}: ${m.value}`), '');
  if (n.snippet) {
    out.push(`\`\`\`${n.snippet.lang}`, n.snippet.code, '```', `From: ${url(n.snippet.from)}`, '');
  }
  out.push(...neighbours(graph, n));
  if (n.docs) out.push(`Docs: [${n.docs.label}](${url(n.docs.href)})`);
  for (const l of n.links) out.push(`Link: [${l.label}](${url(l.href)})`);
  if (n.source) out.push(`Source: [${n.source.label}](${n.source.href})`);
  out.push('');
  return out;
}

export function emitGuideMd(graph: Graph): string {
  const byId = new Map(graph.nodes.map((n) => [n.id, n]));
  const out: string[] = [
    '# The Ethos map',
    '',
    `The Ethos map at ${SITE_URL}/guide draws the whole system as one graph: ${graph.nodes.length} nodes and ${graph.edges.length} relationships. This file is the same content as plain text. Every node lists its neighbours and the reason for each link.`,
    '',
  ];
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
  for (const sec of SECTIONS) {
    const list = graph.nodes.filter((n) => sec.kinds.includes(n.kind));
    if (list.length === 0) continue;
    out.push(`## ${sec.title}`, '');
    for (const n of list) out.push(...nodeSection(graph, n));
  }
  return `${out
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trimEnd()}\n`;
}
