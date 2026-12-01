import type { Graph, GraphEdge, GraphNode } from '../schema';

// Shared by the client logic tests: the root, two section hubs, three concepts (one of them a
// glossary), every edge kind, and a small tour. Typed literals, no casts.

const GH = 'https://github.com/ethosagent/ethos/';
const CONFIG = { label: 'Edit on GitHub', href: `${GH}blob/main/docs/guide/guide.config.yaml` };

function node(over: Partial<GraphNode> & Pick<GraphNode, 'id' | 'kind' | 'title'>): GraphNode {
  return {
    lead: `${over.title} in plain words.`,
    body: '',
    where: [],
    docs: null,
    links: [],
    x: 0,
    y: 0,
    z: 0,
    weight: 1,
    ...over,
  };
}

export const NODES: GraphNode[] = [
  node({
    id: 'overview',
    kind: 'root',
    title: 'Ethos',
    lead: 'The whole map.',
    members: ['section-loop', 'section-models'],
    docs: { label: 'What is Ethos?', href: '/docs/getting-started/what-is-ethos' },
    source: CONFIG,
    weight: 2,
  }),
  node({
    id: 'section-loop',
    kind: 'section',
    section: 'loop',
    number: 3,
    title: 'Agent loop',
    lead: 'The engine that runs one turn.',
    members: ['agent-loop', 'memory'],
    source: CONFIG,
    x: 0,
    y: 100,
    z: 50,
    weight: 4,
  }),
  node({
    id: 'section-models',
    kind: 'section',
    section: 'models',
    number: 4,
    title: 'Models & tools',
    lead: 'Where the thinking and the doing come from.',
    members: ['tools'],
    source: CONFIG,
    x: 100,
    y: 0,
    z: -50,
    weight: 3,
  }),
  node({
    id: 'agent-loop',
    kind: 'concept',
    section: 'loop',
    title: 'Agent loop',
    lead: 'The engine behind every reply.',
    summary: 'One turn: prompt, model, tools, result.',
    body: 'The loop drains to exhaustion.\n\nIt emits typed events.',
    docs: { label: 'Architecture in 90 seconds', href: '/docs/getting-started/architecture' },
    links: [{ label: 'Hooks', href: '/docs/building/hooks' }],
    where: [
      {
        path: 'packages/core/src/agent-loop.ts',
        href: `${GH}blob/main/packages/core/src/agent-loop.ts`,
        why: 'The `AgentLoop` class',
      },
    ],
    source: { label: 'Edit on GitHub', href: `${GH}blob/main/docs/guide/nodes/agent-loop.md` },
    snippet: {
      lang: 'ts',
      code: 'for await (const e of loop.run(m)) {}',
      from: '/docs/building/loop',
    },
    x: 10,
    y: 110,
    z: 50,
    weight: 3,
  }),
  node({
    id: 'memory',
    kind: 'concept',
    section: 'loop',
    title: 'Memory',
    summary: 'MEMORY.md and USER.md.',
    terms: [
      { term: 'Turn', see: 'agent-loop', text: 'One message in, one `reply` out.' },
      { term: 'Scope', text: 'Which memory a turn reads.' },
    ],
    docs: { label: 'Memory', href: '/docs/using/memory' },
    x: -10,
    y: 110,
    z: 50,
    weight: 2,
  }),
  node({
    id: 'tools',
    kind: 'concept',
    section: 'models',
    title: 'Tools',
    summary: 'Actions the model can call.',
    docs: { label: 'Tools', href: '/docs/using/tools' },
    x: 110,
    y: 0,
    z: -50,
    weight: 2,
  }),
];

export const EDGES: GraphEdge[] = [
  { source: 'agent-loop', target: 'memory', kind: 'relates', why: 'the loop reads memory' },
  { source: 'agent-loop', target: 'section-loop', kind: 'part-of', why: 'In section 03' },
  { source: 'agent-loop', target: 'tools', kind: 'relates', why: 'the loop runs tools' },
  { source: 'memory', target: 'section-loop', kind: 'part-of', why: 'In section 03' },
  { source: 'section-loop', target: 'overview', kind: 'part-of', why: 'Section 03 of 7' },
  {
    source: 'section-loop',
    target: 'section-models',
    kind: 'connects',
    why: '1 concept link: Agent loop ↔ Tools',
    weight: 1,
  },
  { source: 'section-models', target: 'overview', kind: 'part-of', why: 'Section 04 of 7' },
  { source: 'tools', target: 'section-models', kind: 'part-of', why: 'In section 04' },
];

export const GRAPH: Graph = {
  version: 3,
  nodes: NODES,
  edges: EDGES,
  tour: {
    chapters: [
      { id: 'start', title: 'Start here' },
      { id: 'loop', title: 'The loop' },
    ],
    steps: [
      { node: 'agent-loop', chapter: 'start', title: 'The loop', text: 'one two three four five' },
      { node: 'section-loop', chapter: 'start', title: 'A section', text: 'six seven eight' },
      {
        node: 'tools',
        chapter: 'loop',
        title: 'Tools',
        text: 'nine ten',
        highlight: ['memory'],
      },
      { node: 'agent-loop', chapter: 'loop', title: 'Back to the loop', text: 'eleven' },
    ],
  },
  bounds: { x: [-10, 110], y: [0, 110], z: [-50, 50] },
};
