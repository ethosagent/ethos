import { describe, expect, it } from 'vitest';
import { build, type GuideSources } from '../guide/build';
import { sampleSources } from './fixtures';

describe('body is not a copy of the summary', () => {
  const long = `${'A sentence that keeps going. '.repeat(10)}`.trim();
  const withDescription = (dir: string, description: string | undefined): GuideSources => {
    const s = sampleSources();
    s.packages = s.packages.map((p) => {
      if (p.dir !== dir) return p;
      const { description: _drop, ...rest } = p;
      return description === undefined ? rest : { ...rest, description };
    });
    return s;
  };
  const find = (g: ReturnType<typeof build>, id: string) => {
    const n = g.nodes.find((x) => x.id === id);
    if (!n) throw new Error(id);
    return n;
  };
  it('leaves the workspace body empty when the description fits in the summary', () => {
    const n = find(build(withDescription('packages/core', 'Short.')), 'pkg-core');
    expect(n.summary).toBe('Short.');
    expect(n.body).toBe('');
  });
  it('keeps a workspace body that is longer than the summary', () => {
    const n = find(build(withDescription('packages/core', long)), 'pkg-core');
    expect(n.summary.length).toBeLessThanOrEqual(160);
    expect(n.body).toBe(long);
  });
  it('leaves a short layer statement out of the body and keeps a long one', () => {
    const s = sampleSources();
    expect(find(build(s), 'layer-core').body).toBe('');
    s.layers = s.layers.map((l) => (l.layer === 'core' ? { ...l, statement: long } : l));
    expect(find(build(s), 'layer-core').body).toBe(long);
  });
  it('falls back to the placeholder summary when package.json has no description', () => {
    const n = find(build(withDescription('packages/core', undefined)), 'pkg-core');
    expect(n.summary).toBe('Workspace package in `packages/core`.');
  });
});

describe('workspaceDocs and doc titles', () => {
  it('gives a workspace node the configured docs link', () => {
    const s = sampleSources();
    const link = { label: 'Read it', href: '/docs/getting-started/glossary' } as const;
    s.config.workspaceDocs = { 'packages/core': link };
    const g = build(s);
    expect(g.nodes.find((n) => n.id === 'pkg-core')?.docs).toEqual(link);
    expect(g.nodes.find((n) => n.id === 'pkg-wiring')?.docs).toBeNull();
    expect(
      g.edges.find((e) => e.source === 'doc-getting-started-glossary' && e.target === 'pkg-core')
        ?.kind,
    ).toBe('explains');
  });
  it('clips a doc title at 60 characters', () => {
    const s = sampleSources();
    const page = s.pages.find((p) => p.route === '/docs/getting-started/glossary');
    if (page) page.title = 'T'.repeat(80);
    const n = build(s).nodes.find((x) => x.id === 'doc-getting-started-glossary');
    expect(n?.title).toHaveLength(60);
    expect(n?.title.endsWith('…')).toBe(true);
  });
});
