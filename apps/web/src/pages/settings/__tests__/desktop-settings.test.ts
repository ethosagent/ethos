import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { buildDesktopPatch } from '../lib/build-config-patch';
import { SETTINGS_INDEX } from '../lib/settings-index';
import { SETTINGS_CATEGORIES } from '../lib/taxonomy';

// plan 08 Task 6.6. The parser's key list is the source of truth for "every
// desktop key"; it is read as source text because apps/web does not depend on
// @ethosagent/config (same technique as settings-index-coverage.test.ts).
const parserSource = readFileSync(
  join(
    import.meta.dirname,
    '..',
    '..',
    '..',
    '..',
    '..',
    '..',
    'packages',
    'config',
    'src',
    'builders',
    'desktop.ts',
  ),
  'utf8',
);
const keyList = /export const DESKTOP_KEYS = \[([\s\S]*?)\] as const;/.exec(parserSource);
const DESKTOP_KEYS = [...(keyList?.[1] ?? '').matchAll(/'([^']+)'/g)].map((m) => m[1] as string);
const executionPane = readFileSync(
  join(import.meta.dirname, '..', 'panes', 'execution.tsx'),
  'utf8',
);

describe('every desktop config key has a Settings control', () => {
  it('reads the parser key list (22 keys, desktop.native among them)', () => {
    expect(DESKTOP_KEYS).toHaveLength(22);
    expect(DESKTOP_KEYS).toContain('native');
  });

  it.each(DESKTOP_KEYS)('desktop.%s is a formName row under Execution › desktop', (key) => {
    const row = SETTINGS_INDEX.find((e) => e.key === `desktop.${key}`);
    expect(row, `no settings-index row for desktop.${key}`).toBeDefined();
    expect(row?.formName).toBe(`desktop.${key}`);
    expect(row?.stateBacked).toBeUndefined();
    expect(row?.category).toBe('execution');
    expect(row?.section).toBe('desktop');
    // The control itself: a `name={['desktop', …]}` literal in the pane.
    const names = key.split('.');
    const literal = `name={[${['desktop', ...names].map((n) => `'${n}'`).join(', ')}]}`;
    expect(executionPane, `no control for desktop.${key}`).toContain(literal);
  });

  it('has no desktop index row without a parser key', () => {
    const rows = SETTINGS_INDEX.filter((e) => e.key?.startsWith('desktop.')).map((e) =>
      (e.key ?? '').slice('desktop.'.length),
    );
    expect(rows.sort()).toEqual([...DESKTOP_KEYS].sort());
  });

  it('adds the section to Execution and nothing to the Desktop shell category', () => {
    const execution = SETTINGS_CATEGORIES.find((c) => c.slug === 'execution');
    expect(execution?.sections.map((s) => s.slug)).toContain('desktop');
    const shell = SETTINGS_CATEGORIES.find((c) => c.slug === 'desktop');
    expect(
      SETTINGS_INDEX.filter((e) => e.category === 'desktop' && e.key?.startsWith('desktop.')),
    ).toEqual([]);
    expect(shell?.label).toBe('Desktop');
  });

  it('adds no Personality editor control', () => {
    const personality = SETTINGS_INDEX.filter((e) => e.category === 'personalities');
    expect(personality.filter((e) => e.key?.startsWith('desktop.'))).toEqual([]);
  });
});

describe('the desktop block on the save path', () => {
  it('an untouched default form saves every default as null (no lines written)', async () => {
    const { configGetFixture } = await import('./config-get-fixture');
    const d = configGetFixture().desktop;
    const patch = buildDesktopPatch({ ...d, image: '' });
    expect(patch.enabled).toBeNull();
    expect(patch.native).toBeNull();
    expect(patch.variant).toBeNull();
    expect(patch.network).toBeNull();
    expect(patch.recording?.frames).toBeNull();
    expect(patch.recording?.video).toBeNull();
    expect(patch.image).toBeNull();
  });

  it('carries a non-default value to the wire and a blank number as a clear', async () => {
    const { configGetFixture } = await import('./config-get-fixture');
    const d = configGetFixture().desktop;
    const patch = buildDesktopPatch({
      ...d,
      enabled: true,
      native: 'auto',
      image: `img@sha256:${'a'.repeat(64)}`,
      resolution: { width: 1024, height: null },
    });
    expect(patch.enabled).toBe(true);
    expect(patch.native).toBe('auto');
    expect(patch.image).toBe(`img@sha256:${'a'.repeat(64)}`);
    expect(patch.resolution).toEqual({ width: 1024, height: null });
  });
});
