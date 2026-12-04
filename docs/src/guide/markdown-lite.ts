import { type ComponentType, createElement, type ReactNode } from 'react';
import { isAllowedHref } from './kinds';

// MarkdownLite (plan D3): paragraphs, `- ` bullets, `code`, **bold**, [text](href).
// Rendered with createElement, never dangerouslySetInnerHTML. Text is a React
// child, so React escapes it: a stray `<b>` shows as text, it is never markup.
// The acceptance rule (`markdownLiteIssues`) lives in ./kinds, shared with the generator's schema.

/** The router's Link, injected so tests never resolve Docusaurus aliases. */
export type MarkdownLink = ComponentType<{ to: string; children?: ReactNode }>;

type Block = { type: 'p'; text: string } | { type: 'ul'; items: string[] };

function parseBlocks(text: string): Block[] {
  const blocks: Block[] = [];
  let paragraph: string[] = [];
  let list: string[] | null = null;
  const flushParagraph = () => {
    if (paragraph.length > 0) blocks.push({ type: 'p', text: paragraph.join(' ') });
    paragraph = [];
  };
  const flushList = () => {
    if (list) blocks.push({ type: 'ul', items: list });
    list = null;
  };
  for (const raw of text.split('\n')) {
    const line = raw.trim();
    if (line === '') {
      flushParagraph();
      flushList();
    } else if (line.startsWith('- ')) {
      flushParagraph();
      list = list ?? [];
      list.push(line.slice(2).trim());
    } else {
      flushList();
      paragraph.push(line);
    }
  }
  flushParagraph();
  flushList();
  return blocks;
}

function renderInline(s: string, Link: MarkdownLink): ReactNode[] {
  const out: ReactNode[] = [];
  let buf = '';
  const flush = () => {
    if (buf !== '') out.push(buf);
    buf = '';
  };
  let i = 0;
  while (i < s.length) {
    if (s[i] === '`') {
      const end = s.indexOf('`', i + 1);
      if (end > i + 1) {
        flush();
        out.push(createElement('code', null, s.slice(i + 1, end)));
        i = end + 1;
        continue;
      }
    } else if (s.startsWith('**', i)) {
      const end = s.indexOf('**', i + 2);
      if (end > i + 2) {
        flush();
        out.push(createElement('strong', null, ...renderInline(s.slice(i + 2, end), Link)));
        i = end + 2;
        continue;
      }
    } else if (s[i] === '[') {
      const mid = s.indexOf('](', i + 1);
      const close = mid > 0 ? s.indexOf(')', mid + 2) : -1;
      if (close > 0) {
        const label = s.slice(i + 1, mid);
        const href = s.slice(mid + 2, close);
        flush();
        // A refused href (javascript:, other hosts) keeps the label as plain text.
        out.push(isAllowedHref(href) ? createElement(Link, { to: href }, label) : label);
        i = close + 1;
        continue;
      }
    }
    buf += s[i];
    i += 1;
  }
  flush();
  return out;
}

/** One line, no blocks: `code`, **bold** and [links] only. For a term, a `why` or a lead row. */
export function renderInlineMarkdown(text: string, LinkComponent: MarkdownLink): ReactNode[] {
  return renderInline(text.replace(/\s+/g, ' ').trim(), LinkComponent);
}

export function renderMarkdownLite(text: string, LinkComponent: MarkdownLink): ReactNode[] {
  return parseBlocks(text).map((block, i) =>
    block.type === 'ul'
      ? createElement(
          'ul',
          { key: i },
          ...block.items.map((item, j) =>
            createElement('li', { key: j }, ...renderInline(item, LinkComponent)),
          ),
        )
      : createElement('p', { key: i }, ...renderInline(block.text, LinkComponent)),
  );
}
