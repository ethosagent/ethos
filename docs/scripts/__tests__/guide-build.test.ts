import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { ROOT_ID, SECTION_IDS, sectionNodeId } from '../../src/guide/kinds';
import type { GraphEdge, GraphNode } from '../../src/guide/schema';
import { nodeIndex, sectionLinks } from '../../src/guide/sections';
import { build, whereHref } from '../guide/build';
import { collectSources } from '../guide/collect';
import { sampleSources } from './fixtures';

const g = build(sampleSources());
const node = (id: string): GraphNode => {
  const n = g.nodes.find((x) => x.id === id);
  if (!n) throw new Error(`no node ${id}`);
  return n;
};
const edge = (s: string, t: string, kind: string): GraphEdge | undefined =>
  g.edges.find((e) => e.source === s && e.target === t && e.kind === kind);

describe('root and section hubs', () => {
  it('builds one root listing the seven hubs in section order', () => {
    const root = node(ROOT_ID);
    expect(root.kind).toBe('root');
    expect(root.section).toBeUndefined();
    expect(root.members).toEqual(SECTION_IDS.map(sectionNodeId));
  });
  it('numbers each hub by its place in SECTION_IDS and keeps its members in order', () => {
    const hub = node('section-loop');
    expect(hub).toMatchObject({ kind: 'section', section: 'loop', number: 3 });
    expect(hub.members).toEqual(['agent-loop', 'memory']);
    expect(edge('section-loop', ROOT_ID, 'part-of')?.why).toBe('Section 03 of 7');
  });
  it('puts each concept in its section, with a part-of edge to the hub', () => {
    expect(node('memory').section).toBe('loop');
    expect(edge('memory', 'section-loop', 'part-of')?.why).toBe('In section 03, Section loop');
  });
  it('leaves a concept that no section lists without a section (V1 and V9 report it)', () => {
    const s = sampleSources();
    s.authored.push({ ...(s.authored[0] as (typeof s.authored)[number]), id: 'stray' });
    const stray = build(s).nodes.find((n) => n.id === 'stray');
    expect(stray?.section).toBeUndefined();
  });
});

describe('concept fields', () => {
  it('carries lead, summary, where, terms and the edit link', () => {
    const n = node('agent-loop');
    expect(n.lead).toBe('What agent-loop is, in plain words.');
    expect(n.where).toEqual([
      {
        path: 'packages/core/src/agent-loop.ts',
        href: 'https://github.com/ethosagent/ethos/blob/main/packages/core/src/agent-loop.ts',
        why: 'The `AgentLoop` class',
      },
      {
        path: 'packages/core',
        href: 'https://github.com/ethosagent/ethos/tree/main/packages/core',
        why: 'Core',
      },
    ]);
    expect(n.source?.href).toBe(
      'https://github.com/ethosagent/ethos/blob/main/docs/guide/nodes/agent-loop.md',
    );
    expect(node('glossary').terms?.map((t) => t.term)).toEqual(['Memory', 'Turn']);
  });
  it('builds where hrefs as tree/ for a directory and blob/ for a file', () => {
    expect(whereHref({ path: 'packages/core/', type: 'dir' })).toBe(
      'https://github.com/ethosagent/ethos/tree/main/packages/core',
    );
    expect(whereHref({ path: 'ARCHITECTURE.md', type: 'file' })).toBe(
      'https://github.com/ethosagent/ethos/blob/main/ARCHITECTURE.md',
    );
  });
  it('stores relates edges with the smaller id first, once', () => {
    expect(edge('agent-loop', 'tools', 'relates')?.why).toBe('the loop executes tools');
    expect(edge('agent-loop', 'gateway', 'relates')?.why).toBe('runs turns');
    expect(g.edges.filter((e) => e.kind === 'relates')).toHaveLength(6);
  });
  it('weight is degree, and nodes and edges are sorted', () => {
    const degree = g.edges.filter((e) => e.source === 'tools' || e.target === 'tools').length;
    expect(node('tools').weight).toBe(degree);
    expect(g.nodes.map((n) => n.id)).toEqual([...g.nodes.map((n) => n.id)].sort());
    const key = (e: GraphEdge) => `${e.source}\u0000${e.target}\u0000${e.kind}`;
    expect(g.edges.map(key)).toEqual([...g.edges.map(key)].sort());
  });
});

describe('section links (connects)', () => {
  it('aggregates every cross-section relates edge into one hub pair with a weight', () => {
    const loopModels = edge('section-loop', 'section-models', 'connects');
    expect(loopModels?.weight).toBe(1);
    expect(loopModels?.why).toBe('1 concept link: Agent loop ↔ Tools');
    const personalityModels = edge('section-models', 'section-personality', 'connects');
    expect(personalityModels?.weight).toBe(1);
    expect(edge('section-channels', 'section-loop', 'connects')?.weight).toBe(1);
  });
  it('ignores relates edges inside one section', () => {
    // agent-loop <-> memory are both in loop: no loop <-> loop edge.
    expect(g.edges.some((e) => e.kind === 'connects' && e.source === e.target)).toBe(false);
    const links = sectionLinks(nodeIndex(g), g.edges);
    expect(links.every((l) => l.hubs[0] !== l.hubs[1])).toBe(true);
  });
  it('counts several concept links between the same two sections as one edge', () => {
    const s = sampleSources();
    const loop = s.authored.find((a) => a.id === 'memory');
    loop?.related.push({ to: 'tools', why: 'memory tools' });
    const built = build(s);
    const e = built.edges.find(
      (x) => x.kind === 'connects' && x.source === 'section-loop' && x.target === 'section-models',
    );
    expect(e?.weight).toBe(2);
    expect(e?.why).toBe('2 concept links: Agent loop ↔ Tools; Memory ↔ Tools');
    expect(built.edges.filter((x) => x.kind === 'connects')).toHaveLength(
      g.edges.filter((x) => x.kind === 'connects').length,
    );
  });
  it('sectionLinks groups by hub pair and keeps the concept edges', () => {
    const links = sectionLinks(nodeIndex(g), g.edges);
    const pair = links.find((l) => l.hubs.join() === 'section-models,section-safety');
    expect(pair?.edges.map((e) => `${e.source}-${e.target}`)).toEqual(['kernel-tools']);
    expect(links.map((l) => l.hubs.join())).toEqual([...links.map((l) => l.hubs.join())].sort());
  });
  it('clips a long why to the 100-character limit', () => {
    const s = sampleSources();
    for (const [i, a] of s.authored.entries()) {
      if (a.id !== 'tools') a.title = `A very long concept title number ${i} for clipping`;
    }
    for (const id of ['memory', 'soul', 'dependency-law']) {
      s.authored.find((a) => a.id === id)?.related.push({ to: 'gateway', why: 'x' });
    }
    for (const e of build(s).edges) expect(e.why.length).toBeLessThanOrEqual(100);
  });
});

describe('collectSources (tmp repo)', () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
  });
  function repo(files: Record<string, string>): string {
    const root = mkdtempSync(join(tmpdir(), 'guide-'));
    dirs.push(root);
    for (const [rel, text] of Object.entries(files)) {
      const full = join(root, rel);
      mkdirSync(join(full, '..'), { recursive: true });
      writeFileSync(full, text);
    }
    return root;
  }
  const base = {
    'packages/core/src/agent-loop.ts': 'export class AgentLoop {}\n',
    'docs/content/using/tools.md':
      '---\ntitle: "Tools"\ndescription: "All tools."\nkind: reference\nslug: tool-list\n---\nBody.\n',
    'docs/guide/guide.config.yaml':
      'root: { title: Ethos, lead: The map. }\nsections:\n  - { id: loop, title: Agent loop, lead: Runs turns., members: [agent-loop] }\n',
    'docs/guide/tour.yaml': 'chapters: []\nsteps: []\n',
    'docs/guide/nodes/agent-loop.md':
      '---\nid: agent-loop\ntitle: Agent loop\nlead: The engine.\nsummary: One turn.\ndocs: null\nwhere:\n  - { path: packages/core/src/agent-loop.ts, why: The class }\n  - { path: packages/core, why: Core }\n  - { path: packages/ghost, why: Gone }\nrelated:\n  - { to: tools, why: runs them }\n---\nThe body.\n',
  };
  it('reads pages, sections, authored nodes and resolves where-paths on disk', () => {
    const s = collectSources(repo(base));
    expect(s.pages[0]).toMatchObject({ route: '/docs/using/tool-list', title: 'Tools' });
    expect(s.config.sections[0]).toMatchObject({ id: 'loop', members: ['agent-loop'] });
    expect(s.authored[0]).toMatchObject({
      id: 'agent-loop',
      lead: 'The engine.',
      body: 'The body.',
      docs: null,
      related: [{ to: 'tools', why: 'runs them' }],
    });
    expect(s.authored[0]?.where.map((w) => w.type)).toEqual(['file', 'dir', 'missing']);
  });
  it('throws with the path when an authored id is not its file name', () => {
    const root = repo({
      ...base,
      'docs/guide/nodes/wrong-name.md':
        '---\nid: agent-loop-2\ntitle: X\nlead: L.\nsummary: Y.\ndocs: null\n---\nz\n',
    });
    expect(() => collectSources(root)).toThrow(/nodes\/wrong-name\.md.*agent-loop-2/);
  });
  it('throws with the file path on a malformed authored node or an old `kind:` key', () => {
    const bad = repo({ ...base, 'docs/guide/nodes/bad.md': '---\nid: bad\n---\nx\n' });
    expect(() => collectSources(bad)).toThrow(/nodes\/bad\.md/);
    const old = repo({
      ...base,
      'docs/guide/nodes/old.md':
        '---\nid: old\nkind: concept\ntitle: X\nlead: L.\nsummary: Y.\ndocs: null\n---\nz\n',
    });
    expect(() => collectSources(old)).toThrow(/nodes\/old\.md/);
  });
  it('throws when guide.config.yaml is missing or names an unknown section', () => {
    const { 'docs/guide/guide.config.yaml': _gone, ...rest } = base;
    expect(() => collectSources(repo(rest))).toThrow(/guide\.config\.yaml/);
    const unknown = repo({
      ...base,
      'docs/guide/guide.config.yaml':
        'root: { title: E, lead: L. }\nsections:\n  - { id: personalities, title: P, lead: L., members: [] }\n',
    });
    expect(() => collectSources(unknown)).toThrow(/guide\.config\.yaml/);
  });
});
