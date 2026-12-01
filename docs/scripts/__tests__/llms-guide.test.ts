import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { EXTRA_CARDS } from '../generate-cards';
import {
  appendGuideCorpus,
  collectLlmsPages,
  LLMS_TXT_BUDGET_BYTES,
  readGuideMarkdown,
  renderLinkIndex,
  renderMapSection,
} from '../generate-llms';

const SITE = 'https://ethosagent.ai';
const GUIDE_MD = join(__dirname, '..', '..', 'static', 'guide.md');

describe('renderMapSection', () => {
  const text = renderMapSection(SITE).join('\n');

  it('opens with ## Map and links /guide and /guide.md', () => {
    expect(text.startsWith('## Map\n')).toBe(true);
    expect(text).toContain(`(${SITE}/guide)`);
    expect(text).toContain(`(${SITE}/guide.md)`);
  });

  it('adds well under 1 KB to llms.txt', () => {
    expect(Buffer.byteLength(text, 'utf8')).toBeLessThan(1024);
  });
});

describe('llms.txt on the real tree', () => {
  const txt = renderLinkIndex(collectLlmsPages());

  it('places ## Map after Getting started and before Using', () => {
    const map = txt.indexOf('\n## Map\n');
    expect(map).toBeGreaterThan(txt.indexOf('\n## Getting started\n'));
    expect(map).toBeLessThan(txt.indexOf('\n## Using\n'));
  });

  it('stays within the 64 KiB budget', () => {
    expect(Buffer.byteLength(txt, 'utf8')).toBeLessThanOrEqual(LLMS_TXT_BUDGET_BYTES);
  });
});

describe('appendGuideCorpus', () => {
  it('appends the guide as a final --- section, keeping the existing corpus', () => {
    const out = appendGuideCorpus('# Full\n\nbody\n', '# The Ethos map\n\n## Tour\n');
    expect(out.startsWith('# Full\n\nbody\n')).toBe(true);
    expect(out).toContain(`\n---\n\nSource: ${SITE}/guide\n\n# The Ethos map`);
    expect(out.endsWith('## Tour\n')).toBe(true);
  });
});

describe('readGuideMarkdown', () => {
  it('throws the documented error when static/guide.md is missing', () => {
    const dir = mkdtempSync(join(tmpdir(), 'llms-'));
    try {
      expect(() => readGuideMarkdown(join(dir, 'guide.md'))).toThrow(
        'static/guide.md missing: run generate-guide first',
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

// guide.md is gitignored; it exists once `generate-guide` (prebuild) has run.
describe.skipIf(!existsSync(GUIDE_MD))('generated guide.md', () => {
  const md = readFileSync(GUIDE_MD, 'utf8');

  it.each(['# The Ethos map', '## Tour', '## 01 Start here', '## 07 Architecture'])(
    'has the section %s',
    (heading) => {
      expect(md).toContain(`${heading}\n`);
    },
  );

  it('survives the round trip into llms-full', () => {
    expect(appendGuideCorpus('# Full\n', md)).toContain(md.trim());
  });
});

describe('EXTRA_CARDS', () => {
  it('declares the guide card', () => {
    const card = EXTRA_CARDS.find((c) => c.slug === 'guide');
    expect(card?.title).toBe('The Ethos map');
    expect(card?.description.length).toBeGreaterThan(0);
  });
});
