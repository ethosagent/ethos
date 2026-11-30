import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { ACCENT_TOKEN, ACCENTS, KIND_STYLE, NODE_KINDS } from '../kinds';
import {
  dim,
  nodeToken,
  parseColor,
  SCENE_ROLE_TOKENS,
  sceneTokenNames,
  toSceneColors,
} from '../theme';

const here = dirname(fileURLToPath(import.meta.url));
const css = readFileSync(join(here, '../../css/custom.css'), 'utf8').replace(
  /\/\*[\s\S]*?\*\//g,
  '',
);

/** Declarations of every block whose selector is exactly `selector`; later blocks win. */
function declsOf(selector: string): Map<string, string> {
  const out = new Map<string, string>();
  const esc = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const block = new RegExp(`(?:^|[;}])\\s*${esc}\\s*\\{([^}]*)\\}`, 'g');
  for (const b of css.matchAll(block)) {
    for (const d of (b[1] ?? '').matchAll(/(--[\w-]+)\s*:\s*([^;]+);/g)) {
      out.set(d[1] ?? '', (d[2] ?? '').trim());
    }
  }
  return out;
}

const rootDecls = declsOf(':root');
const darkOverrides = declsOf('[data-theme="dark"]');
const modes = {
  light: rootDecls,
  // Dark inherits :root and overrides it, exactly as the cascade does.
  dark: new Map([...rootDecls, ...darkOverrides]),
};

/** Resolve a token through var() chains within one mode. Throws on a missing token or a cycle. */
function resolve(mode: 'light' | 'dark', token: string, seen: string[] = []): string {
  if (seen.includes(token)) throw new Error(`var() cycle: ${[...seen, token].join(' -> ')}`);
  const raw = modes[mode].get(token);
  if (raw === undefined) throw new Error(`${token} is not defined in the ${mode} block`);
  const m = /^var\(\s*(--[\w-]+)\s*(?:,[^)]*)?\)$/.exec(raw);
  return m?.[1] ? resolve(mode, m[1], [...seen, token]) : raw;
}

describe('KIND_STYLE (CP-2)', () => {
  it('covers every NodeKind and the legend, badge and mesh read the same token', () => {
    for (const kind of NODE_KINDS) {
      expect(KIND_STYLE[kind], kind).toBeDefined();
      expect(nodeToken({ kind })).toBe(KIND_STYLE[kind].token);
    }
  });

  it('uses the personality accent token for a personality that has one', () => {
    for (const accent of ACCENTS) {
      expect(nodeToken({ kind: 'personality', accent })).toBe(ACCENT_TOKEN[accent]);
    }
    expect(nodeToken({ kind: 'personality' })).toBe(KIND_STYLE.personality.token);
  });

  it('does not redefine KIND_STYLE in theme.ts', () => {
    const src = readFileSync(join(here, '../theme.ts'), 'utf8');
    expect(src).not.toMatch(/const\s+KIND_STYLE\b/);
    expect(src).toMatch(/from '\.\/kinds'/);
  });
});

describe('toSceneColors', () => {
  const read = (name: string) => `value(${name})`;

  it('maps every role through the injected reader', () => {
    const c = toSceneColors(read);
    expect(c.background).toBe(`value(${SCENE_ROLE_TOKENS.background})`);
    expect(c.edge).toBe(`value(${SCENE_ROLE_TOKENS.edge})`);
    expect(c.edgeFocus).toBe(`value(${SCENE_ROLE_TOKENS.edgeFocus})`);
    expect(c.label).toBe(`value(${SCENE_ROLE_TOKENS.label})`);
    for (const kind of NODE_KINDS) expect(c.kinds[kind]).toBe(`value(${KIND_STYLE[kind].token})`);
    for (const a of ACCENTS) expect(c.accents[a]).toBe(`value(${ACCENT_TOKEN[a]})`);
  });

  it('trims what the reader returns (getPropertyValue keeps leading spaces)', () => {
    expect(toSceneColors(() => '  #123456 ').background).toBe('#123456');
  });

  it('throws naming the token when the reader returns nothing', () => {
    expect(() => toSceneColors(() => '')).toThrow(/--ethos-/);
  });
});

describe('dim (CP-7)', () => {
  it('blends 85% toward the background', () => {
    // 255 * 0.15 = 38.25 -> 38 = 0x26
    expect(dim('#ffffff', '#000000', 0.85)).toBe('#262626');
    // 0 * 0.15 + 255 * 0.85 = 216.75 -> 217 = 0xd9
    expect(dim('#000000', '#ffffff', 0.85)).toBe('#d9d9d9');
  });

  it('is the identity at 0 and the background at 1', () => {
    expect(dim('#4a9eff', '#0f0f0f', 0)).toBe('#4a9eff');
    expect(dim('#4a9eff', '#0f0f0f', 1)).toBe('#0f0f0f');
  });

  it('reads short hex and rgb() the way a browser may return them', () => {
    expect(parseColor('#fff')).toEqual([255, 255, 255]);
    expect(parseColor('rgb(10, 20, 30)')).toEqual([10, 20, 30]);
    expect(dim('rgb(255, 255, 255)', '#000', 0.5)).toBe('#808080');
  });

  it('rejects a colour it cannot read', () => {
    expect(() => dim('var(--x)', '#000000', 0.5)).toThrow(/colour/);
  });
});

describe('token drift against custom.css (CP-2, CP-7)', () => {
  it('finds both theme blocks', () => {
    expect(rootDecls.size).toBeGreaterThan(20);
    expect(darkOverrides.size).toBeGreaterThan(5);
  });

  const tokens = sceneTokenNames();

  it('lists every role, kind and accent token', () => {
    for (const t of Object.values(SCENE_ROLE_TOKENS)) expect(tokens).toContain(t);
    for (const k of NODE_KINDS) expect(tokens).toContain(KIND_STYLE[k].token);
    for (const a of ACCENTS) expect(tokens).toContain(ACCENT_TOKEN[a]);
  });

  for (const mode of ['light', 'dark'] as const) {
    it(`resolves every token to a concrete colour in the ${mode} block`, () => {
      for (const token of tokens) {
        const value = resolve(mode, token);
        expect(() => parseColor(value), `${token} -> ${value} (${mode})`).not.toThrow();
      }
    });
  }

  it('resolves a var() chain (the self-test of the resolver)', () => {
    expect(modes.dark.get('--ethos-link')).toBe('var(--ethos-accent-researcher-text)');
    expect(resolve('dark', '--ethos-link')).toBe(resolve('dark', '--ethos-accent-researcher-text'));
    expect(resolve('light', '--ethos-link')).toBe(
      resolve('light', '--ethos-accent-researcher-text'),
    );
    // The chain resolves per block: the same name gives a different colour in light and dark.
    expect(resolve('light', '--ethos-link')).not.toBe(resolve('dark', '--ethos-link'));
  });

  it('a token defined only in :root is not reported missing in the dark block', () => {
    expect(darkOverrides.has('--ethos-accent-researcher')).toBe(false);
    expect(resolve('dark', '--ethos-accent-researcher')).toBe(
      resolve('light', '--ethos-accent-researcher'),
    );
  });

  it('flags a token that exists in neither block', () => {
    expect(() => resolve('light', '--ethos-not-a-token')).toThrow(/not defined/);
    expect(() => resolve('dark', '--ethos-not-a-token')).toThrow(/not defined/);
  });
});

describe('only personalities carry an accent colour (Q1, T4/T9)', () => {
  it('no doc node uses --ethos-link, which is the researcher accent in dark mode', () => {
    expect(KIND_STYLE.doc.token).not.toBe('--ethos-link');
    expect(resolve('dark', '--ethos-link')).toBe(resolve('dark', ACCENT_TOKEN.researcher));
  });

  it('no non-personality kind resolves to an identity accent in either mode', () => {
    for (const mode of ['light', 'dark'] as const) {
      const accents = new Set(
        [...ACCENTS.map((a) => resolve(mode, ACCENT_TOKEN[a])), resolve(mode, '--ethos-link')].map(
          (v) => v.toLowerCase(),
        ),
      );
      for (const kind of NODE_KINDS) {
        if (kind === 'personality') continue;
        const v = resolve(mode, KIND_STYLE[kind].token).toLowerCase();
        expect(accents.has(v), `${kind} (${mode}) -> ${v}`).toBe(false);
      }
    }
  });

  it('every kind token is a neutral --ethos-text-* or --ethos-border-* token', () => {
    for (const kind of NODE_KINDS) {
      if (kind === 'personality') continue;
      expect(KIND_STYLE[kind].token, kind).toMatch(/^--ethos-(text|border)-[a-z]+$/);
    }
  });
});

describe('no hex literals in guide source (global constraint)', () => {
  it('has none in non-test TypeScript under docs/src/guide', () => {
    const dir = join(here, '..');
    for (const f of readdirSync(dir).filter((n) => n.endsWith('.ts'))) {
      const src = readFileSync(join(dir, f), 'utf8');
      expect(src, f).not.toMatch(/['"`]#[0-9a-fA-F]{3,8}['"`]/);
    }
  });
});
