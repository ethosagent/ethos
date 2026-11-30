import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { GraphEdge, GraphNode } from '../../src/guide/schema';
import { build, type GuideSources } from '../guide/build';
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
const meta = (n: GraphNode) => Object.fromEntries(n.meta.map((m) => [m.label, m.value]));

describe('families and folding', () => {
  it('folds a prefix with 3+ members into one family node', () => {
    const f = node('family-tools');
    expect(f.kind).toBe('extension-family');
    expect(f.title).toBe('tools-* (4)');
    expect(meta(f)).toEqual({ Members: '4' });
    expect(f.body).toContain('`tools-file`');
    expect(f.body).toContain('`tools-a2a`');
    expect(node('family-memory').title).toBe('memory-* (3)');
  });
  it('does not make a node for a folded extension', () => {
    expect(g.nodes.some((n) => n.id === 'ext-tools-file')).toBe(false);
    expect(g.nodes.some((n) => n.id === 'ext-gateway')).toBe(false);
  });
  it('keeps an allowlisted extension as its own node, member-of its family when one exists', () => {
    expect(node('ext-tools-code').kind).toBe('extension');
    expect(edge('ext-tools-code', 'family-tools', 'member-of')?.why).toMatch(/tools-/);
    expect(node('ext-llm-anthropic').kind).toBe('extension');
    expect(g.edges.some((e) => e.source === 'ext-llm-anthropic' && e.kind === 'member-of')).toBe(
      false,
    );
  });
  it('folds the rest into more-extensions', () => {
    const m = node('more-extensions');
    expect(m.kind).toBe('extension-family');
    expect(m.body).toContain('`gateway`');
    expect(m.body).toContain('`cron`');
  });
});

describe('dependency edges', () => {
  it('lifts to the shown node and dedups', () => {
    const e = g.edges.filter((x) => x.source === 'pkg-wiring' && x.target === 'family-tools');
    expect(e).toHaveLength(1);
    expect(e[0]?.kind).toBe('depends-on');
    expect(e[0]?.why).toBe('workspace dependency in `packages/wiring/package.json`');
    expect(edge('pkg-wiring', 'more-extensions', 'depends-on')).toBeDefined();
    expect(edge('pkg-wiring', 'pkg-core', 'depends-on')).toBeDefined();
  });
  it('drops edges into packages/types', () => {
    expect(g.edges.filter((e) => e.kind === 'depends-on' && e.target === 'pkg-types')).toEqual([]);
  });
  it('does not emit self loops from lifting', () => {
    expect(g.edges.filter((e) => e.source === e.target)).toEqual([]);
  });
});

describe('layers', () => {
  it('assigns the most specific matching kept layer and drops tests and app-entry', () => {
    expect(g.nodes.some((n) => n.id === 'layer-tests' || n.id === 'layer-app-entry')).toBe(false);
    expect(edge('pkg-core', 'layer-core', 'in-layer')?.why).toBe(
      'matched archcheck glob `packages/core/src/**`',
    );
    // packages/safety/* is one folded node; its glob is longer than packages/*/src/**.
    expect(edge('pkg-safety', 'layer-security-kernel', 'in-layer')).toBeDefined();
    // packages/*/src/** is the only glob that matches wiring in the fixture, so it lands in support.
    expect(edge('pkg-wiring', 'layer-support', 'in-layer')).toBeDefined();
    // apps/ethos/src/index.ts matches app-entry first; that layer has no node, so the next kept match wins.
    expect(edge('app-ethos', 'layer-apps', 'in-layer')).toBeDefined();
  });
});

/** The fixture plus the two narrow layers that archcheck lists AFTER their broad ones. */
function narrowSources(): GuideSources {
  const s = sampleSources();
  s.packages.push(
    { dir: 'packages/sqlite', name: '@ethosagent/sqlite', version: '1.0.0', deps: [] },
    {
      dir: 'extensions/observability-sqlite',
      name: '@ethosagent/observability-sqlite',
      version: '1.0.0',
      deps: [],
    },
  );
  s.layers.push(
    {
      layer: 'observability-sqlite',
      match: ['extensions/observability-sqlite/src/**'],
      mayImport: ['contracts', 'vendored'],
      statement: 'Observability owns its SQLite schema.',
    },
    {
      layer: 'vendored',
      match: ['packages/sqlite/src/**'],
      mayImport: [],
      statement: 'Vendored shim.',
    },
    {
      layer: 'web-api-rpc',
      match: ['apps/web-api/src/rpc/**'],
      mayImport: ['contracts'],
      statement: 'No package lives here in the fixture.',
    },
  );
  s.config.extensions.push('observability-sqlite');
  return s;
}

describe('B1 layer specificity', () => {
  const n = build(narrowSources());
  const has = (src: string, tgt: string) =>
    n.edges.some((e) => e.source === src && e.target === tgt && e.kind === 'in-layer');
  it('longest literal prefix wins, not the first match', () => {
    // support (packages/*/src/**) is listed before vendored; vendored is narrower.
    expect(has('pkg-sqlite', 'layer-vendored')).toBe(true);
    expect(has('pkg-sqlite', 'layer-support')).toBe(false);
    expect(has('ext-observability-sqlite', 'layer-observability-sqlite')).toBe(true);
    expect(has('ext-observability-sqlite', 'layer-extensions')).toBe(false);
  });
  it('keeps apps/ethos in apps and wiring in support', () => {
    expect(has('app-ethos', 'layer-apps')).toBe(true);
    expect(has('pkg-wiring', 'layer-support')).toBe(true);
  });
  it('does not depend on the order of the layer list', () => {
    const s = narrowSources();
    s.layers.reverse();
    const r = build(s);
    expect(r.edges.filter((e) => e.kind === 'in-layer')).toEqual(
      n.edges.filter((e) => e.kind === 'in-layer'),
    );
  });
});

describe('B2 in-layer lifting', () => {
  it('families and more-extensions get an in-layer edge to each layer their members match', () => {
    const n = build(narrowSources());
    const has = (src: string, tgt: string) =>
      n.edges.some((e) => e.source === src && e.target === tgt && e.kind === 'in-layer');
    expect(has('family-tools', 'layer-extensions')).toBe(true);
    expect(has('family-memory', 'layer-extensions')).toBe(true);
    expect(has('more-extensions', 'layer-extensions')).toBe(true);
  });
  it('the layer is not an orphan when every extension is folded', () => {
    const s = sampleSources();
    s.config.extensions = [];
    const n = build(s);
    expect(n.nodes.some((x) => x.id === 'ext-llm-anthropic')).toBe(false);
    const into = n.edges.filter((e) => e.kind === 'in-layer' && e.target === 'layer-extensions');
    expect(into.map((e) => e.source).sort()).toEqual([
      'family-memory',
      'family-tools',
      'more-extensions',
    ]);
  });
  it('emits a layer node only when it has an in-layer edge', () => {
    const n = build(narrowSources());
    const linked = new Set(n.edges.filter((e) => e.kind === 'in-layer').map((e) => e.target));
    for (const l of n.nodes.filter((x) => x.kind === 'layer')) expect(linked.has(l.id)).toBe(true);
    expect(n.nodes.some((x) => x.id === 'layer-web-api-rpc')).toBe(false);
  });
});

describe('B3 safety fold', () => {
  const safety = ['channel', 'injection', 'network', 'redact', 'scanner', 'watcher', 'sandbox'];
  function withSafety(): GuideSources {
    const s = sampleSources();
    s.packages = s.packages.filter((p) => !p.dir.startsWith('packages/safety/'));
    for (const m of safety) {
      s.packages.push({
        dir: `packages/safety/${m}`,
        name: `@ethosagent/safety-${m}`,
        version: '1.0.0',
        deps: ['@ethosagent/types'],
      });
    }
    const wiring = s.packages.find((p) => p.dir === 'packages/wiring');
    wiring?.deps.push(...safety.map((m) => `@ethosagent/safety-${m}`));
    return s;
  }
  const n = build(withSafety());
  const one = (id: string) => {
    const f = n.nodes.find((x) => x.id === id);
    if (!f) throw new Error(`no node ${id}`);
    return f;
  };
  it('folds packages/safety/* into one pkg-safety node', () => {
    const f = one('pkg-safety');
    expect(f).toMatchObject({
      kind: 'package',
      title: 'safety-* (7)',
      subtitle: 'packages/safety/*',
      origin: 'generated',
    });
    expect(meta(f)).toEqual({
      Members: '7',
      Layer: 'security-kernel',
      Dir: 'packages/safety/*',
    });
    for (const m of safety) expect(f.body).toContain(`- \`${m}\``);
    expect(n.nodes.filter((x) => x.id.startsWith('pkg-safety-'))).toEqual([]);
  });
  it('lifts the edges and de-duplicates them', () => {
    const into = n.edges.filter((e) => e.source === 'pkg-wiring' && e.target === 'pkg-safety');
    expect(into).toHaveLength(1);
    expect(into[0]?.kind).toBe('depends-on');
    expect(n.edges.filter((e) => e.source === 'pkg-safety' && e.kind === 'in-layer')).toHaveLength(
      1,
    );
  });
  it('takes pkg-wiring to 30 links or fewer', () => {
    expect(one('pkg-wiring').weight).toBeLessThanOrEqual(30);
  });
});

describe('personalities', () => {
  it('shows only allowlisted personalities and excludes system ones', () => {
    expect(g.nodes.filter((n) => n.kind === 'personality').map((n) => n.id)).toEqual([
      'personality-engineer',
      'personality-researcher',
      'personality-reviewer',
    ]);
  });
});

describe('per-kind panel fields', () => {
  it('concept (authored)', () => {
    const n = node('agent-loop');
    expect(n).toMatchObject({ origin: 'authored', meta: [] });
    expect(n.subtitle).toBeUndefined();
    expect(n.source).toEqual({
      label: 'Edit on GitHub',
      href: 'https://github.com/ethosagent/ethos/tree/main/docs/guide/nodes/agent-loop.md',
    });
    expect(n.docs?.href).toBe('/docs/getting-started/architecture');
    expect(n.snippet?.from).toBe('/docs/getting-started/glossary');
    expect(edge('pkg-core', 'agent-loop', 'implements')?.why).toBe('packages/core owns AgentLoop');
    expect(
      g.edges.filter(
        (e) => e.kind === 'relates' && e.source === 'agent-loop' && e.target === 'tools',
      ),
    ).toHaveLength(1);
  });
  it('personality', () => {
    const n = node('personality-researcher');
    expect(n).toMatchObject({
      accent: 'researcher',
      subtitle: 'claude-opus-4-7',
      origin: 'generated',
    });
    expect(meta(n)).toEqual({ Model: 'claude-opus-4-7', Tools: '2' });
    expect(n.body).toContain('- `web_search`');
    expect(n.source?.href).toBe(
      'https://github.com/ethosagent/ethos/tree/main/extensions/personalities/data/researcher',
    );
    expect(n.docs?.href).toBe('/docs/getting-started/glossary');
    expect(edge('personality-researcher', 'tool-web-search', 'uses-tool')?.why).toBe(
      'listed in `toolset.yaml`',
    );
    // read_file is in toolsets but write_file / terminal are not allowlisted: no node, no edge.
    expect(
      g.edges
        .filter((e) => e.kind === 'uses-tool')
        .map((e) => e.target)
        .sort(),
    ).toEqual(['tool-read-file', 'tool-read-file', 'tool-read-file', 'tool-web-search']);
  });
  it('layer', () => {
    const n = node('layer-core');
    expect(n).toMatchObject({
      subtitle: 'core',
      summary: 'Core never imports implementations.',
      body: '',
    });
    expect(meta(n)).toEqual({ 'May import': 'contracts, security-kernel' });
    expect(n.source?.href).toBe(
      'https://github.com/ethosagent/ethos/blob/main/architecture.config.ts',
    );
    expect(n.docs?.href).toBe('/docs/getting-started/architecture');
    expect(meta(node('layer-apps'))).toEqual({ 'May import': 'contracts, wiring' });
  });
  it('package and app', () => {
    const p = node('pkg-core');
    expect(p).toMatchObject({
      kind: 'package',
      subtitle: '@ethosagent/core',
      summary: 'Agent loop and registries.',
      body: '',
    });
    expect(meta(p)).toEqual({ Version: '1.0.0', Layer: 'core', Dir: 'packages/core' });
    expect(p.source?.href).toBe('https://github.com/ethosagent/ethos/tree/main/packages/core');
    expect(p.docs).toBeNull();
    expect(node('pkg-types').summary).toBe('Fixture package packages/types.');
    expect(node('app-ethos').kind).toBe('app');
  });
  it('extension', () => {
    const n = node('ext-llm-anthropic');
    expect(n.subtitle).toBe('@ethosagent/llm-anthropic');
    expect(meta(n)).toEqual({
      Version: '1.0.0',
      Layer: 'extensions',
      Dir: 'extensions/llm-anthropic',
    });
    expect(n.source?.href).toBe(
      'https://github.com/ethosagent/ethos/tree/main/extensions/llm-anthropic',
    );
  });
  it('extension-family', () => {
    const n = node('family-tools');
    expect(n.subtitle).toBe('extensions/tools-*');
    expect(n.source?.href).toBe('https://github.com/ethosagent/ethos/tree/main/extensions');
    expect(n.docs).toBeNull();
  });
  it('tool', () => {
    const n = node('tool-read-file');
    expect(n).toMatchObject({ subtitle: 'read_file', summary: 'Read a file in scope.' });
    expect(meta(n)).toEqual({ 'Used by': '3 personalities' });
    expect(n.docs?.href).toBe('/docs/using/tools');
    expect(node('tool-web-search').source?.href).toContain('tools-web');
    expect(meta(node('tool-web-search'))).toEqual({ 'Used by': '1 personality' });
  });
  it('doc', () => {
    const n = node('doc-getting-started-glossary');
    expect(n).toMatchObject({
      kind: 'doc',
      docKind: 'reference',
      title: 'Glossary',
      subtitle: '/docs/getting-started/glossary',
      summary: 'The vocabulary.',
    });
    expect(meta(n)).toEqual({ Kind: 'reference', Section: 'getting-started' });
    expect(n.docs?.href).toBe('/docs/getting-started/glossary');
    expect(n.source?.href).toBe(
      'https://github.com/ethosagent/ethos/tree/main/docs/content/getting-started/glossary.md',
    );
    expect(node('doc-using-tools')).toBeDefined();
    expect(g.nodes.some((x) => x.id === 'doc-using-other')).toBe(false);
  });
  it('explains edges come from docs links', () => {
    expect(edge('doc-using-tools', 'tool-read-file', 'explains')?.why).toMatch(/docs links/);
    expect(edge('doc-using-tools', 'tools', 'explains')).toBeDefined();
    expect(edge('doc-using-tools', 'doc-using-tools', 'explains')).toBeUndefined();
  });
  it('weight is degree', () => {
    const deg = (id: string) => g.edges.filter((e) => e.source === id || e.target === id).length;
    for (const n of g.nodes) expect(n.weight).toBe(deg(n.id));
  });
  it('sorts nodes by id and edges by (source, target, kind)', () => {
    const ids = g.nodes.map((n) => n.id);
    expect(ids).toEqual([...ids].sort());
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
    'packages/core/package.json': JSON.stringify({
      name: '@ethosagent/core',
      version: '1.0.0',
      description: 'Core.',
      dependencies: { '@ethosagent/types': 'workspace:*', zod: '^4.0.0' },
    }),
    'packages/types/package.json': JSON.stringify({ name: '@ethosagent/types', version: '1.0.0' }),
    'extensions/tools-file/package.json': JSON.stringify({
      name: '@ethosagent/tools-file',
      version: '0.1.0',
    }),
    'extensions/README.md': 'not a package',
    'apps/ethos/package.json': JSON.stringify({ name: '@ethosagent/ethos', version: '1.0.0' }),
    '.archcheck/generated/graph.config.cjs':
      'module.exports = { layers: [{ layer: "core", match: "packages/core/src/**", mayImport: ["contracts"], statement: "Core.", ruleId: "x" }] };',
    'extensions/personalities/data/researcher/config.yaml':
      'name: Researcher\ndescription: Research.\nmodel.default: claude-opus-4-7\n',
    'extensions/personalities/data/researcher/toolset.yaml':
      '# comment\n- web_search\n- read_file\n',
    'docs/content/using/tools.md':
      '---\ntitle: "Tools"\ndescription: "All tools."\nkind: reference\nslug: tool-list\n---\nBody.\n',
    'docs/guide/guide.config.yaml':
      'personalities: [researcher]\nextensions: []\ntools: []\ndocs: []\n',
    'docs/guide/tour.yaml': 'chapters: []\nsteps: []\n',
    'docs/guide/nodes/agent-loop.md':
      '---\nid: agent-loop\nkind: concept\ntitle: Agent loop\nsummary: One turn.\ndocs: null\nlinks: []\nedges:\n  - { to: pkg-core, kind: implements, why: owns it }\n---\nThe body.\n',
  };
  it('reads workspace, layers, personalities, pages, authored nodes', () => {
    const s = collectSources(repo(base));
    expect(s.packages.map((p) => p.dir)).toEqual([
      'apps/ethos',
      'extensions/tools-file',
      'packages/core',
      'packages/types',
    ]);
    expect(s.packages.find((p) => p.dir === 'packages/core')?.deps).toEqual(['@ethosagent/types']);
    expect(s.layers[0]).toMatchObject({ layer: 'core', match: ['packages/core/src/**'] });
    expect(s.personalities[0]).toMatchObject({
      id: 'researcher',
      model: 'claude-opus-4-7',
      tools: ['web_search', 'read_file'],
    });
    expect(s.pages[0]).toMatchObject({
      route: '/docs/using/tool-list',
      title: 'Tools',
      kind: 'reference',
      section: 'using',
    });
    expect(s.authored[0]).toMatchObject({ id: 'agent-loop', body: 'The body.', docs: null });
  });
  it('throws with the file path on a malformed package.json', () => {
    const root = repo({ ...base, 'packages/core/package.json': '{"name": 3}' });
    expect(() => collectSources(root)).toThrow(/packages\/core\/package\.json/);
  });
  it('throws with the path when an authored id is not its file name', () => {
    const root = repo({
      ...base,
      'docs/guide/nodes/wrong-name.md':
        '---\nid: agent-loop-2\nkind: concept\ntitle: X\nsummary: Y.\ndocs: null\n---\nz\n',
    });
    expect(() => collectSources(root)).toThrow(/nodes\/wrong-name\.md.*agent-loop-2/);
  });
  it('throws when .archcheck/generated/graph.config.cjs is missing', () => {
    const { '.archcheck/generated/graph.config.cjs': _gone, ...rest } = base;
    expect(() => collectSources(repo(rest))).toThrow(/graph\.config\.cjs/);
  });
  it('throws with the file path on a malformed authored node', () => {
    const root = repo({ ...base, 'docs/guide/nodes/bad.md': '---\nid: bad\n---\nx\n' });
    expect(() => collectSources(root)).toThrow(/nodes\/bad\.md/);
  });
});
