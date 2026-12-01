import { parseLivingSoul, serializeLivingSoul } from '@ethosagent/personalities';
import { parseToolsetYaml } from '@ethosagent/types';
import { describe, expect, it } from 'vitest';
import { applyOp, canonicalManifest, manifestDiff, VariantOpError, variantIdOf } from '../manifest';
import type { VariantManifest } from '../types';

const SOUL = serializeLivingSoul({
  core: 'I am Sage. Never lie.\n',
  expression: 'Be brief.\n',
  learningLog: [],
});

const parentFiles = (): Record<string, string | null> => ({
  'SOUL.md': SOUL,
  'toolset.yaml': '- read_file\n- terminal\n- web_search\n',
  'config.yaml': 'name: Sage\ncontext_layering.mode: static\nmodel: m1\n',
  'skills/a.md': '---\nname: a\n---\nbody a\n',
});

describe('manifest canonicalisation', () => {
  it('variantId is stable under key order', () => {
    const a: VariantManifest = {
      personalityId: 'sage',
      files: { 'SOUL.md': 'h1', 'toolset.yaml': 'h2', 'config.yaml': 'h3' },
    };
    const b: VariantManifest = {
      personalityId: 'sage',
      files: { 'config.yaml': 'h3', 'toolset.yaml': 'h2', 'SOUL.md': 'h1' },
    };
    expect(canonicalManifest(a)).toBe(canonicalManifest(b));
    expect(variantIdOf(a)).toBe(variantIdOf(b));
    expect(variantIdOf(a)).toMatch(/^[0-9a-f]{64}$/);
  });

  it('variantId changes with content, null and personality', () => {
    const base: VariantManifest = {
      personalityId: 'sage',
      files: { 'SOUL.md': 'h1', 'toolset.yaml': null, 'config.yaml': 'h3' },
    };
    const ids = new Set([
      variantIdOf(base),
      variantIdOf({ ...base, personalityId: 'other' }),
      variantIdOf({ ...base, files: { ...base.files, 'SOUL.md': 'h9' } }),
      variantIdOf({ ...base, files: { ...base.files, 'toolset.yaml': 'h2' } }),
    ]);
    expect(ids.size).toBe(4);
  });
});

describe('manifest null entries', () => {
  it('a null entry and a missing key give the same canonical form and id', () => {
    const withNull = {
      personalityId: 'sage',
      files: { 'SOUL.md': 'h1', 'toolset.yaml': null },
    } as VariantManifest;
    const without = {
      personalityId: 'sage',
      files: { 'SOUL.md': 'h1' },
    } as unknown as VariantManifest;
    expect(canonicalManifest(withNull)).toBe(canonicalManifest(without));
    expect(variantIdOf(withNull)).toBe(variantIdOf(without));
  });

  it('golden: variantId of a fixed manifest is pinned', () => {
    const m = {
      personalityId: 'sage',
      files: { 'toolset.yaml': '- a\n', 'SOUL.md': 'h1', 'config.yaml': null },
    } as VariantManifest;
    expect(canonicalManifest(m)).toBe(
      '{"personalityId":"sage","files":{"SOUL.md":"h1","toolset.yaml":"- a\\n"}}',
    );
    expect(variantIdOf(m)).toBe('0ce3ba7e5543b2778ea29c9b765160f3d1e86f6dd008eef76e826c063b3b0509');
  });
});

describe('applyOp', () => {
  it('expression.rewrite keeps Core bytes', () => {
    const child = applyOp(parentFiles(), {
      kind: 'expression.rewrite',
      text: 'Be warm and brief.\n',
      rationale: 'tone',
    });
    const before = parseLivingSoul(SOUL);
    const after = parseLivingSoul(child['SOUL.md'] ?? '');
    expect(after.core).toBe(before.core);
    expect(after.learningLog).toEqual(before.learningLog);
    expect(after.expression).toBe('Be warm and brief.\n');
    // Every other file is untouched.
    expect(child['toolset.yaml']).toBe(parentFiles()['toolset.yaml']);
  });

  it('does not mutate its input', () => {
    const parent = parentFiles();
    applyOp(parent, { kind: 'skill.remove', file: 'skills/a.md', rationale: 'r' });
    expect(parent).toEqual(parentFiles());
  });

  it('toolset.remove renders via renderToolsetYaml', () => {
    const child = applyOp(parentFiles(), {
      kind: 'toolset.remove',
      tools: ['terminal'],
      rationale: 'r',
    });
    expect(child['toolset.yaml']).toBe('- read_file\n- web_search\n');
    expect(parseToolsetYaml(child['toolset.yaml'] ?? '')).toEqual(['read_file', 'web_search']);
  });

  it('toolset.remove of a tool that is not listed throws', () => {
    expect(() =>
      applyOp(parentFiles(), { kind: 'toolset.remove', tools: ['nope'], rationale: 'r' }),
    ).toThrow(VariantOpError);
  });

  it('toolset.restore appends tools that are missing, once', () => {
    const removed = applyOp(parentFiles(), {
      kind: 'toolset.remove',
      tools: ['terminal'],
      rationale: 'r',
    });
    const restored = applyOp(removed, {
      kind: 'toolset.restore',
      tools: ['terminal', 'read_file'],
      rationale: 'r',
    });
    expect(parseToolsetYaml(restored['toolset.yaml'] ?? '')).toEqual([
      'read_file',
      'web_search',
      'terminal',
    ]);
  });

  it('skill ops refuse a prototype-pollution path instead of no-opping', () => {
    for (const kind of ['skill.rewrite', 'skill.create', 'skill.remove'] as const) {
      const op =
        kind === 'skill.remove'
          ? { kind, file: '__proto__', rationale: 'r' }
          : { kind, file: '__proto__', content: 'x', rationale: 'r' };
      expect(() => applyOp(parentFiles(), op), kind).toThrow(/path/);
    }
  });

  it('skill.remove sets null', () => {
    const child = applyOp(parentFiles(), {
      kind: 'skill.remove',
      file: 'skills/a.md',
      rationale: 'r',
    });
    expect(child['skills/a.md']).toBeNull();
  });

  it('skill.create and skill.rewrite enforce existence', () => {
    const created = applyOp(parentFiles(), {
      kind: 'skill.create',
      file: 'skills/b.md',
      content: 'b\n',
      rationale: 'r',
    });
    expect(created['skills/b.md']).toBe('b\n');
    expect(() =>
      applyOp(parentFiles(), {
        kind: 'skill.create',
        file: 'skills/a.md',
        content: 'x',
        rationale: 'r',
      }),
    ).toThrow(VariantOpError);
    expect(() =>
      applyOp(parentFiles(), {
        kind: 'skill.rewrite',
        file: 'skills/zzz.md',
        content: 'x',
        rationale: 'r',
      }),
    ).toThrow(VariantOpError);
    const rewritten = applyOp(parentFiles(), {
      kind: 'skill.rewrite',
      file: 'skills/a.md',
      content: 'new\n',
      rationale: 'r',
    });
    expect(rewritten['skills/a.md']).toBe('new\n');
  });

  it('config.set edits exactly one key', () => {
    const child = applyOp(parentFiles(), {
      kind: 'config.set',
      key: 'context_layering.mode',
      value: 'off',
      rationale: 'r',
    });
    expect(child['config.yaml']).toBe('name: Sage\ncontext_layering.mode: off\nmodel: m1\n');
    const added = applyOp(parentFiles(), {
      kind: 'config.set',
      key: 'context_layering.max_depth',
      value: '2',
      rationale: 'r',
    });
    expect(added['config.yaml']).toBe(
      'name: Sage\ncontext_layering.mode: static\nmodel: m1\ncontext_layering.max_depth: 2\n',
    );
  });
});

describe('manifestDiff', () => {
  it('lists changed relPaths, sorted, including add and remove', () => {
    const a: VariantManifest = {
      personalityId: 'sage',
      files: { 'SOUL.md': 'h1', 'toolset.yaml': 'h2', 'config.yaml': 'h3', 'skills/a.md': 's1' },
    };
    const b: VariantManifest = {
      personalityId: 'sage',
      files: { 'SOUL.md': 'h1', 'toolset.yaml': 'h9', 'config.yaml': 'h3', 'skills/b.md': 's2' },
    };
    expect(manifestDiff(a, b)).toEqual(['skills/a.md', 'skills/b.md', 'toolset.yaml']);
    expect(manifestDiff(a, a)).toEqual([]);
  });

  it('treats a missing key and null as the same', () => {
    const a: VariantManifest = {
      personalityId: 'sage',
      files: { 'SOUL.md': 'h1', 'toolset.yaml': null, 'config.yaml': 'h3' },
    };
    const b: VariantManifest = {
      personalityId: 'sage',
      files: { 'SOUL.md': 'h1', 'config.yaml': 'h3' } as VariantManifest['files'],
    };
    expect(manifestDiff(a, b)).toEqual([]);
  });
});
