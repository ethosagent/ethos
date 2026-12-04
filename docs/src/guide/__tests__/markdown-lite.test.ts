import { createElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { isAllowedHref, markdownLiteIssues } from '../kinds';
import { type MarkdownLink, renderMarkdownLite } from '../markdown-lite';

const Link: MarkdownLink = ({ to, children }) => createElement('a', { href: to }, children);

function html(text: string): string {
  const nodes: ReactNode[] = renderMarkdownLite(text, Link);
  return renderToStaticMarkup(createElement('div', null, ...nodes));
}

describe('renderMarkdownLite', () => {
  it('renders paragraphs, bullets, code, bold and links', () => {
    const out = html(
      'First **bold** and `code` here.\n\nSecond [docs](/docs/intro#x) para.\n\n- one\n- two',
    );
    expect(out).toBe(
      '<div><p>First <strong>bold</strong> and <code>code</code> here.</p>' +
        '<p>Second <a href="/docs/intro#x">docs</a> para.</p>' +
        '<ul><li>one</li><li>two</li></ul></div>',
    );
  });

  it('refuses a javascript: href and keeps only the label text', () => {
    const out = html('[click](javascript:alert(1)) and [ok](/docs/a)');
    expect(out).not.toContain('javascript');
    expect(out).toContain('click');
    expect(out).toContain('<a href="/docs/a">ok</a>');
  });

  it('allows GitHub links for this repo and refuses other hosts', () => {
    const out = html(
      '[src](https://github.com/ethosagent/ethos/tree/main/x) [bad](https://evil.example/x)',
    );
    expect(out).toContain('href="https://github.com/ethosagent/ethos/tree/main/x"');
    expect(out).not.toContain('evil.example');
  });

  it('allows < inside a code span (Promise<void>)', () => {
    const out = html('Returns `Promise<void>` always.');
    expect(out).toBe('<div><p>Returns <code>Promise&lt;void&gt;</code> always.</p></div>');
  });

  it('never emits raw HTML: tags outside a code span are escaped text', () => {
    const out = html('hello <b>x</b> <img src=x onerror=alert(1)>');
    expect(out).not.toContain('<b>');
    expect(out).not.toContain('<img');
    expect(out).toContain('&lt;b&gt;');
  });

  it('leaves unclosed markers as literal text', () => {
    expect(html('a `b and **c and [d](')).toBe('<div><p>a `b and **c and [d](</p></div>');
  });
});

describe('markdownLiteIssues', () => {
  it('accepts a body with Promise<void> in backticks', () => {
    expect(markdownLiteIssues('The hook returns `Promise<void>`.')).toEqual([]);
  });

  it('rejects raw HTML outside a code span', () => {
    expect(markdownLiteIssues('Use <b>this</b> and `Promise<void>`.')).toEqual([
      'HTML is not allowed',
    ]);
  });

  it('rejects headings, images and links with a refused href', () => {
    expect(markdownLiteIssues('# Title')).toContain('headings are not allowed');
    expect(markdownLiteIssues('![alt](/x.png)')).toContain('images are not allowed');
    expect(markdownLiteIssues('[x](javascript:alert(1))')).toEqual([
      'link href not allowed: javascript:alert(1',
    ]);
  });

  it('does not flag a heading marker or a bad link that sits inside a code span', () => {
    expect(markdownLiteIssues('see `# not a heading` and `[x](javascript:y)`')).toEqual([]);
  });
});

describe('isAllowedHref', () => {
  it('refuses a `..` segment, which would climb out of /docs', () => {
    expect(isAllowedHref('/docs/../x')).toBe(false);
    expect(isAllowedHref('/docs/a/../../x')).toBe(false);
    expect(isAllowedHref('/docs/a/..')).toBe(false);
    expect(isAllowedHref('/docs/a/..#frag')).toBe(false);
    expect(isAllowedHref('/docs/a..b')).toBe(true);
    expect(isAllowedHref('/docs/getting-started/architecture#x')).toBe(true);
  });

  it('refuses a `..` segment in a GitHub link too', () => {
    expect(isAllowedHref('https://github.com/ethosagent/ethos/../../evil/repo')).toBe(false);
    expect(isAllowedHref('https://github.com/ethosagent/ethos/blob/main/a.md')).toBe(true);
  });
});
