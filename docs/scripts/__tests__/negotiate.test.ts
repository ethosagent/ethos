import { describe, expect, it } from 'vitest';
import { decide, prefersMarkdown } from '../../functions/_middleware';

describe('prefersMarkdown', () => {
  it.each([
    ['text/markdown', true],
    ['text/markdown, text/html;q=0.9', true],
    ['text/markdown, text/html', true],
    ['text/html, text/markdown', false],
    ['text/html;q=0.5, text/markdown;q=0.8', true],
    ['text/markdown;q=0.5, */*', false],
    ['text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8', false],
    ['*/*', false],
    ['text/markdown;q=0', false],
  ])('%s → %s', (accept, expected) => {
    expect(prefersMarkdown(accept)).toBe(expected);
  });

  it('treats a missing header as HTML', () => {
    expect(prefersMarkdown(null)).toBe(false);
  });
});

describe('decide', () => {
  it('serves markdown for a docs route when Accept prefers it, with or without the slash', () => {
    const want = {
      kind: 'serve-markdown',
      markdownPath: '/docs/using/quickstart.md',
      htmlPath: '/docs/using/quickstart',
    };
    expect(decide('GET', '/docs/using/quickstart', 'text/markdown')).toEqual(want);
    expect(decide('GET', '/docs/using/quickstart/', 'text/markdown')).toEqual(want);
    expect(decide('GET', '/docs/', 'text/markdown')).toEqual({
      kind: 'serve-markdown',
      markdownPath: '/docs.md',
      htmlPath: '/docs',
    });
  });

  it('passes HTML through, marked for Vary + alternate Link', () => {
    expect(decide('GET', '/docs/using/quickstart/', 'text/html')).toEqual({
      kind: 'html',
      markdownPath: '/docs/using/quickstart.md',
    });
  });

  it('marks a .md request for a canonical Link to the HTML', () => {
    expect(decide('GET', '/docs/using/quickstart.md', 'text/markdown')).toEqual({
      kind: 'markdown',
      htmlPath: '/docs/using/quickstart',
    });
    expect(decide('GET', '/docs.md', null)).toEqual({ kind: 'markdown', htmlPath: '/docs' });
  });

  it('leaves non-docs paths, files and non-GET methods alone', () => {
    expect(decide('GET', '/guide', 'text/markdown')).toEqual({ kind: 'pass' });
    expect(decide('GET', '/llms.txt', 'text/markdown')).toEqual({ kind: 'pass' });
    expect(decide('GET', '/docsx', 'text/markdown')).toEqual({ kind: 'pass' });
    expect(decide('GET', '/docs/img/a.png', 'text/markdown')).toEqual({ kind: 'pass' });
    expect(decide('POST', '/docs/using/quickstart', 'text/markdown')).toEqual({ kind: 'pass' });
  });
});
