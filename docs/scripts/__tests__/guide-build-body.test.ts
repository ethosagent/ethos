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

describe('layer summaries, clipping and version meta', () => {
  const find = (g: ReturnType<typeof build>, id: string) => {
    const n = g.nodes.find((x) => x.id === id);
    if (!n) throw new Error(id);
    return n;
  };
  const withStatement = (statement: string): GuideSources => {
    const s = sampleSources();
    s.layers = s.layers.map((l) => (l.layer === 'core' ? { ...l, statement } : l));
    return s;
  };
  it('capitalises a layer summary that starts with a plain word', () => {
    expect(
      find(build(withStatement('core never imports implementations (§II)')), 'layer-core').summary,
    ).toBe('Core never imports implementations (§II)');
  });
  it('leaves a summary alone when it starts with an identifier', () => {
    for (const first of [
      '@ethosagent/types has no deps',
      'safety-kernel has no deps',
      'a/b has no deps',
    ]) {
      expect(find(build(withStatement(first)), 'layer-core').summary).toBe(first);
    }
  });
  it('clips on a word boundary and never produces "@et…"', () => {
    const statement = `Depends only on ${'@ethosagent/types, '.repeat(20)}and nothing else.`;
    const n = find(build(withStatement(statement)), 'layer-core');
    expect(n.summary.length).toBeLessThanOrEqual(160);
    expect(n.summary.endsWith('…')).toBe(true);
    expect(n.summary).not.toMatch(/@et…$/);
    expect(n.summary.slice(0, -1)).toMatch(/@ethosagent\/types$/);
    expect(n.body.endsWith('…') || n.body === statement.replace(/\s+/g, ' ')).toBe(true);
  });
  it('does not cut mid-word or leave an open code span', () => {
    const statement = `${'word '.repeat(30)}\`some code span here\` and more words after it`;
    const n = find(build(withStatement(statement)), 'layer-core');
    expect(n.summary.endsWith('…')).toBe(true);
    expect((n.summary.match(/`/g) ?? []).length % 2).toBe(0);
    expect(n.summary.slice(0, -1)).toMatch(/\bword$/);
  });
  it('clips a doc label on a word boundary within 40 characters', () => {
    const s = sampleSources();
    const page = s.pages.find((p) => p.route === '/docs/getting-started/glossary');
    if (page) page.title = 'A long documentation page title that goes past the limit';
    const n = find(build(s), 'doc-getting-started-glossary');
    expect(n.docs?.label).toBe('A long documentation page title that…');
    expect(n.docs?.label.length).toBeLessThanOrEqual(40);
    expect(n.title).toBe('A long documentation page title that goes past the limit');
  });
  it('drops the Version row when it is 0.0.0', () => {
    const s = sampleSources();
    s.packages = s.packages.map((p) =>
      p.dir === 'packages/core' ? { ...p, version: '0.0.0' } : p,
    );
    const labels = find(build(s), 'pkg-core').meta.map((m) => m.label);
    expect(labels).toEqual(['Layer', 'Dir']);
  });
});
