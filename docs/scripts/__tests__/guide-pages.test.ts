import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { collectLlmsPages } from '../generate-llms';
import { collectPages, parseFrontMatter, routeFor } from '../guide/pages';

// guide/pages.ts is the one route and front-matter module: generate-guide.ts and generate-llms.ts
// both use it. Slug rules follow Docusaurus plugin-content-docs lib/slug.js `computeSlug`.

const CONTENT = join(__dirname, '..', '..', 'content');

describe('routeFor', () => {
  it('uses the file path without a slug', () => {
    expect(routeFor('using/tools.md', undefined)).toBe('/docs/using/tools');
    expect(routeFor('intro.mdx', undefined)).toBe('/docs/intro');
  });
  it('slug: / is the docs root', () => {
    expect(routeFor('intro.md', '/')).toBe('/docs');
  });
  it('a relative slug replaces the last segment', () => {
    expect(routeFor('platforms/slack.md', 'platform-slack')).toBe('/docs/platforms/platform-slack');
    expect(routeFor('changelog.md', 'changelog')).toBe('/docs/changelog');
  });
  it('an absolute slug is the whole route under /docs, not appended to the directory', () => {
    expect(routeFor('a/b.md', '/foo')).toBe('/docs/foo');
    expect(routeFor('a/b.md', '/foo/bar')).toBe('/docs/foo/bar');
    expect(routeFor('b.md', '/foo')).toBe('/docs/foo');
    expect(routeFor('a/b.md', '/foo/')).toBe('/docs/foo');
  });
  it('a relative slug with ../ resolves against the directory', () => {
    expect(routeFor('a/b/c.md', '../x')).toBe('/docs/a/x');
  });
});

describe('parseFrontMatter', () => {
  it('parses LF front matter and returns the body', () => {
    const r = parseFrontMatter('---\ntitle: "T"\nslug: /x\n---\nbody\n');
    expect(r.fm).toEqual({ title: 'T', slug: '/x' });
    expect(r.body).toBe('body\n');
  });
  it('parses CRLF front matter the same as LF, with no stray carriage returns', () => {
    const lf = parseFrontMatter('---\ntitle: T\ndescription: D\nagent: false\n---\nline\n');
    const crlf = parseFrontMatter(
      '---\r\ntitle: T\r\ndescription: D\r\nagent: false\r\n---\r\nline\r\n',
    );
    expect(crlf.fm).toEqual(lf.fm);
    expect(crlf.fm.agent).toBe('false');
    expect(crlf.body).toBe('line\r\n');
  });
  it('returns the source untouched when there is no front matter', () => {
    expect(parseFrontMatter('no fm')).toEqual({ fm: {}, body: 'no fm' });
  });
});

describe('collectPages on a temp tree', () => {
  const dir = mkdtempSync(join(tmpdir(), 'pages-'));
  const put = (rel: string, text: string) => {
    mkdirSync(dirname(join(dir, rel)), { recursive: true });
    writeFileSync(join(dir, rel), text);
  };
  put('a/crlf.md', '---\r\ntitle: Crlf\r\nslug: /top\r\nagent: false\r\n---\r\nbody\r\n');
  put('a/abs.md', '---\ntitle: Abs\nslug: /elsewhere\n---\nbody\n');
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  it('routes an absolute slug to /docs/<slug> and reads CRLF flags', () => {
    const pages = collectPages(dir);
    expect(pages.find((p) => p.relPath === 'a/abs.md')?.route).toBe('/docs/elsewhere');
    const crlf = pages.find((p) => p.relPath === 'a/crlf.md');
    expect(crlf?.route).toBe('/docs/top');
    expect(crlf?.agent).toBe(false);
    expect(crlf?.title).toBe('Crlf');
  });
  it('llms collection hides agent: false pages (CRLF included) and shares the routes', () => {
    const pages = collectLlmsPages(dir);
    expect(pages.map((p) => p.relPath)).toEqual(['a/abs.md']);
    expect(pages[0]?.routePath).toBe('/docs/elsewhere');
  });
});

describe('real content', () => {
  const pages = collectPages(CONTENT);
  const route = (rel: string) => pages.find((p) => p.relPath === rel)?.route;

  it('keeps the known real slug routes', () => {
    expect(route('intro.md')).toBe('/docs');
    expect(route('platforms/slack.md')).toBe('/docs/platforms/platform-slack');
    expect(route('platforms/capability-matrix.md')).toBe(
      '/docs/platforms/channel-capability-matrix',
    );
    expect(route('security/controls.md')).toBe('/docs/security/security-controls');
    expect(route('troubleshooting.md')).toBe('/docs/troubleshooting');
  });
  it('every real relative slug is directory + slug, and routes are unique', () => {
    for (const p of pages) {
      const slug = /^slug:\s*(.+)$/m.exec(p.raw)?.[1]?.trim();
      if (!slug || slug.startsWith('/')) continue;
      const dir = p.relPath.includes('/')
        ? `${p.relPath.slice(0, p.relPath.lastIndexOf('/'))}/`
        : '';
      expect(p.route, p.relPath).toBe(`/docs/${dir}${slug}`);
    }
    expect(new Set(pages.map((p) => p.route)).size).toBe(pages.length);
  });
  it('llms.txt pages and the guide pages agree on every route', () => {
    const guide = new Map(pages.map((p) => [p.relPath, p.route]));
    for (const p of collectLlmsPages()) expect(p.routePath, p.relPath).toBe(guide.get(p.relPath));
  });
});
