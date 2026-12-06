import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { SuiteNotes } from '../SuiteNotes';

// plan 02b S3: the notes line under a suite row (e.g. an ignored colliding user directory).
// apps/web has no jsdom, so static markup.

describe('SuiteNotes', () => {
  it('renders one dim line per note', () => {
    const out = renderToStaticMarkup(
      createElement(SuiteNotes, { notes: ['a user directory is ignored', 'second'] }),
    );
    expect(out).toBe(
      '<div class="eval-suite-dim">a user directory is ignored</div><div class="eval-suite-dim">second</div>',
    );
  });

  it('renders nothing without notes', () => {
    expect(renderToStaticMarkup(createElement(SuiteNotes, {}))).toBe('');
    expect(renderToStaticMarkup(createElement(SuiteNotes, { notes: [] }))).toBe('');
  });
});
