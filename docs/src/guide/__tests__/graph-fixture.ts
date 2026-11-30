import type { Graph, GraphEdge, GraphNode } from '../schema';

// Shared by the T4 logic tests: one node of every kind, a small tour, and
// every edge kind. Typed literals, no casts.

const GH = 'https://github.com/ethosagent/ethos/';

function node(over: Partial<GraphNode> & Pick<GraphNode, 'id' | 'kind' | 'title'>): GraphNode {
  return {
    summary: `${over.title} summary.`,
    body: '',
    docs: null,
    links: [],
    meta: [],
    origin: 'generated',
    x: 0,
    y: 0,
    z: 0,
    weight: 1,
    ...over,
  };
}

export const NODES: GraphNode[] = [
  node({
    id: 'agent-loop',
    kind: 'concept',
    title: 'Agent loop',
    summary: 'One turn: prompt, model, tools, result.',
    body: 'The loop drains to exhaustion.\n\nIt emits typed events.',
    docs: { label: 'Architecture in 90 seconds', href: '/docs/getting-started/architecture' },
    links: [{ label: 'Hooks', href: '/docs/building/hooks' }],
    source: { label: 'Edit', href: `${GH}blob/main/docs/guide/nodes/agent-loop.md` },
    snippet: {
      lang: 'ts',
      code: 'for await (const e of loop.run(m)) {}',
      from: '/docs/building/loop',
    },
    origin: 'authored',
    x: 10,
    y: 0,
    z: 0,
    weight: 4,
  }),
  node({
    id: 'toolset',
    kind: 'concept',
    title: 'Toolset',
    docs: { label: 'Toolsets', href: '/docs/building/toolsets' },
    origin: 'authored',
    x: -10,
  }),
  node({
    id: 'researcher',
    kind: 'personality',
    title: 'Researcher',
    subtitle: 'claude-opus-4',
    accent: 'researcher',
    docs: { label: 'Researcher', href: '/docs/using/researcher' },
    meta: [
      { label: 'Model', value: 'claude-opus-4' },
      { label: 'Tools', value: '2' },
    ],
    source: { label: 'Source', href: `${GH}tree/main/extensions/personalities/data/researcher` },
    y: 10,
  }),
  node({
    id: 'layer-core',
    kind: 'layer',
    title: 'Core',
    subtitle: 'core',
    docs: { label: 'The layer law', href: '/docs/building/layers' },
    meta: [{ label: 'May import', value: 'contracts' }],
    source: { label: 'Source', href: `${GH}blob/main/architecture.config.ts` },
    y: -10,
  }),
  node({
    id: 'pkg-core',
    kind: 'package',
    title: 'Core package',
    subtitle: '@ethosagent/core',
    meta: [
      { label: 'Version', value: '0.9.0' },
      { label: 'Layer', value: 'core' },
      { label: 'Dir', value: 'packages/core' },
    ],
    source: { label: 'Source', href: `${GH}tree/main/packages/core` },
    z: 10,
    weight: 6,
  }),
  node({
    id: 'app-ethos',
    kind: 'app',
    title: 'Ethos CLI',
    subtitle: '@ethosagent/ethos',
    meta: [{ label: 'Dir', value: 'apps/ethos' }],
    source: { label: 'Source', href: `${GH}tree/main/apps/ethos` },
    z: -10,
  }),
  node({
    id: 'ext-anthropic',
    kind: 'extension',
    title: 'llm-anthropic',
    subtitle: '@ethosagent/llm-anthropic',
    meta: [{ label: 'Layer', value: 'extensions' }],
    source: { label: 'Source', href: `${GH}tree/main/extensions/llm-anthropic` },
    x: 20,
  }),
  node({
    id: 'fam-tools',
    kind: 'extension-family',
    title: 'tools-* (37)',
    subtitle: 'extensions/tools-*',
    meta: [{ label: 'Members', value: '37' }],
    source: { label: 'Source', href: `${GH}tree/main/extensions` },
    x: -20,
  }),
  node({
    id: 'tool-bash',
    kind: 'tool',
    title: 'bash',
    subtitle: 'bash',
    docs: { label: 'Bash tool', href: '/docs/using/tools#bash' },
    meta: [{ label: 'Used by', value: '1 personality' }],
    snippet: { lang: 'bash', code: 'ethos run bash', from: '/docs/using/tools' },
    y: 20,
  }),
  node({
    id: 'doc-quickstart',
    kind: 'doc',
    title: 'Quickstart',
    subtitle: '/docs/getting-started/quickstart',
    docKind: 'tutorial',
    docs: { label: 'Quickstart', href: '/docs/getting-started/quickstart' },
    meta: [
      { label: 'Kind', value: 'tutorial' },
      { label: 'Section', value: 'getting-started' },
    ],
    source: { label: 'Edit', href: `${GH}tree/main/docs/content/getting-started/quickstart.md` },
    y: -20,
  }),
];

export const EDGES: GraphEdge[] = [
  { source: 'pkg-core', target: 'layer-core', kind: 'in-layer', why: 'matched archcheck glob' },
  { source: 'app-ethos', target: 'pkg-core', kind: 'depends-on', why: 'workspace dependency' },
  { source: 'ext-anthropic', target: 'pkg-core', kind: 'depends-on', why: 'workspace dependency' },
  { source: 'ext-anthropic', target: 'fam-tools', kind: 'member-of', why: 'extensions prefix' },
  { source: 'researcher', target: 'tool-bash', kind: 'uses-tool', why: 'listed in toolset.yaml' },
  { source: 'doc-quickstart', target: 'tool-bash', kind: 'explains', why: 'page covers it' },
  { source: 'pkg-core', target: 'agent-loop', kind: 'implements', why: 'owns the loop' },
  { source: 'agent-loop', target: 'toolset', kind: 'relates', why: 'the loop runs tools' },
];

export const GRAPH: Graph = {
  version: 2,
  nodes: NODES,
  edges: EDGES,
  tour: {
    chapters: [
      { id: 'start', title: 'Start here' },
      { id: 'loop', title: 'The loop' },
    ],
    steps: [
      { node: 'agent-loop', chapter: 'start', title: 'The loop', text: 'one two three four five' },
      { node: 'researcher', chapter: 'start', title: 'A personality', text: 'six seven eight' },
      {
        node: 'tool-bash',
        chapter: 'loop',
        title: 'Tools',
        text: 'nine ten',
        highlight: ['researcher'],
      },
      { node: 'agent-loop', chapter: 'loop', title: 'Back to the loop', text: 'eleven' },
    ],
  },
  bounds: { x: [-20, 20], y: [-20, 20], z: [-10, 10] },
};

/** A hub with `n` package dependents, for cap tests. */
export function hubGraph(n: number): Graph {
  const hub = node({ id: 'hub', kind: 'package', title: 'Hub' });
  const spokes = Array.from({ length: n }, (_, i) =>
    node({ id: `spoke-${String(i).padStart(2, '0')}`, kind: 'package', title: `Spoke ${i}` }),
  );
  return {
    version: 2,
    nodes: [hub, ...spokes],
    edges: spokes.map((s) => ({
      source: s.id,
      target: 'hub',
      kind: 'depends-on' as const,
      why: 'workspace dependency',
    })),
    tour: { chapters: [], steps: [] },
    bounds: { x: [0, 0], y: [0, 0], z: [0, 0] },
  };
}
