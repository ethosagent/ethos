import { describe, expect, it } from 'vitest';
import { injectMarkdownAlternate } from '../../plugins/json-ld';
import { markdownPathFor, mirrorTargets, renderMarkdownMirror } from '../../plugins/raw-markdown';

const SITE = 'https://ethosagent.ai';
const page = {
  title: 'Quickstart',
  description: 'Install the CLI.',
  route: '/docs/using/quickstart',
  body: '\nInstall the CLI.\n\n## Goal\n',
};

describe('renderMarkdownMirror', () => {
  it('opens with title, Source, Last updated and Description, then the body', () => {
    expect(renderMarkdownMirror(page, SITE, '2026-11-03')).toBe(
      '# Quickstart\n\nSource: https://ethosagent.ai/docs/using/quickstart\nLast updated: 2026-11-03\nDescription: Install the CLI.\n\nInstall the CLI.\n\n## Goal\n',
    );
  });

  it('omits Last updated when git gives no date, and Description when empty', () => {
    const md = renderMarkdownMirror({ ...page, description: '' }, SITE, undefined);
    expect(md).not.toContain('Last updated:');
    expect(md).not.toContain('Description:');
    expect(md.startsWith('# Quickstart\n\nSource: ')).toBe(true);
  });

  it('keeps a body H1 instead of adding a second one', () => {
    const md = renderMarkdownMirror(
      { ...page, body: '# Cron tool\n\nBody.\n' },
      SITE,
      '2026-01-02',
    );
    expect(md.match(/^# /gm)).toHaveLength(1);
    expect(md.startsWith('# Cron tool\n\nSource: ')).toBe(true);
    expect(md.endsWith('\n\nBody.\n')).toBe(true);
  });
});

describe('mirror paths', () => {
  it('maps a route to its .md twin', () => {
    expect(markdownPathFor('/docs/using/quickstart')).toBe('/docs/using/quickstart.md');
    expect(markdownPathFor('/docs')).toBe('/docs.md');
  });

  it('writes a slug-renamed page at its route and keeps the old file-path copy', () => {
    expect(
      mirrorTargets({ relPath: 'platforms/slack.md', route: '/docs/platforms/platform-slack' }),
    ).toEqual(['docs/platforms/platform-slack.md', 'docs/platforms/slack.md']);
    expect(mirrorTargets({ relPath: 'intro.md', route: '/docs' })).toEqual([
      'docs.md',
      'docs/intro.md',
    ]);
    expect(
      mirrorTargets({ relPath: 'using/quickstart.md', route: '/docs/using/quickstart' }),
    ).toEqual(['docs/using/quickstart.md']);
  });
});

describe('injectMarkdownAlternate', () => {
  const html = '<html><head><title>x</title></head><body></body></html>';
  const href = `${SITE}/docs/using/quickstart.md`;

  it('adds the alternate link inside <head>', () => {
    expect(injectMarkdownAlternate(html, href)).toContain(
      `<link rel="alternate" type="text/markdown" href="${href}"></head>`,
    );
  });

  it('is idempotent', () => {
    const once = injectMarkdownAlternate(html, href);
    expect(injectMarkdownAlternate(once, href)).toBe(once);
  });
});
