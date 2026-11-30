import { ACCENT_TOKEN, ACCENTS, type Accent, KIND_STYLE, NODE_KINDS, type NodeKind } from './kinds';

// Scene colours (D5 "Theme"). three.js does not read CSS, so the scene asks an injected
// reader for each token's value. custom.css stays the only place a colour is written;
// no hex literal lives here. KIND_STYLE is imported, never redefined.

/** Scene roles that are not a node kind or an accent. */
export const SCENE_ROLE_TOKENS = {
  background: '--ethos-bg-base',
  edge: '--ethos-border-strong',
  edgeFocus: '--ethos-text-secondary',
  label: '--ethos-text-primary',
} as const;

export interface SceneColors {
  background: string;
  edge: string;
  edgeFocus: string;
  label: string;
  kinds: Record<NodeKind, string>;
  accents: Record<Accent, string>;
}

/** The CSS token a node is drawn with: its accent for a personality, else its kind's token. */
export function nodeToken(node: { kind: NodeKind; accent?: Accent | undefined }): string {
  if (node.kind === 'personality' && node.accent !== undefined) return ACCENT_TOKEN[node.accent];
  return KIND_STYLE[node.kind].token;
}

/** Every token name the scene reads, once each. The drift test checks them against custom.css. */
export function sceneTokenNames(): string[] {
  return [
    ...new Set([
      ...Object.values(SCENE_ROLE_TOKENS),
      ...NODE_KINDS.map((k) => KIND_STYLE[k].token),
      ...ACCENTS.map((a) => ACCENT_TOKEN[a]),
    ]),
  ];
}

function record<K extends string>(keys: readonly K[], value: (k: K) => string): Record<K, string> {
  const out: Partial<Record<K, string>> = {};
  for (const k of keys) out[k] = value(k);
  // Every key was assigned in the loop above.
  return out as Record<K, string>;
}

/** In the browser, `read` is `(n) => getComputedStyle(document.documentElement).getPropertyValue(n)`. */
export function toSceneColors(read: (token: string) => string): SceneColors {
  const get = (token: string): string => {
    const value = read(token).trim();
    if (value === '') throw new Error(`Theme token ${token} has no value`);
    return value;
  };
  return {
    background: get(SCENE_ROLE_TOKENS.background),
    edge: get(SCENE_ROLE_TOKENS.edge),
    edgeFocus: get(SCENE_ROLE_TOKENS.edgeFocus),
    label: get(SCENE_ROLE_TOKENS.label),
    kinds: record(NODE_KINDS, (k) => get(KIND_STYLE[k].token)),
    accents: record(ACCENTS, (a) => get(ACCENT_TOKEN[a])),
  };
}

type Rgb = [number, number, number];

/** #rgb, #rrggbb or rgb()/rgba(): the forms a browser can hand back for a custom property. */
export function parseColor(input: string): Rgb {
  const s = input.trim().toLowerCase();
  const hexByte = (h: string | undefined) => Number.parseInt(h ?? '', 16);
  const short = /^#([0-9a-f])([0-9a-f])([0-9a-f])$/.exec(s);
  if (short)
    return [
      hexByte(`${short[1]}${short[1]}`),
      hexByte(`${short[2]}${short[2]}`),
      hexByte(`${short[3]}${short[3]}`),
    ];
  const long = /^#([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})(?:[0-9a-f]{2})?$/.exec(s);
  if (long) return [hexByte(long[1]), hexByte(long[2]), hexByte(long[3])];
  const fn = /^rgba?\(\s*(\d+)\s*[, ]\s*(\d+)\s*[, ]\s*(\d+)/.exec(s);
  if (fn) return [Number(fn[1]), Number(fn[2]), Number(fn[3])];
  throw new Error(`Cannot read colour: ${input}`);
}

const hex2 = (n: number) =>
  Math.round(Math.min(255, Math.max(0, n)))
    .toString(16)
    .padStart(2, '0');

/** Blend `color` toward `background` by `amount` (0 keeps it, 1 is the background). CP-7 uses 0.85. */
export function dim(color: string, background: string, amount = 0.85): string {
  const fg = parseColor(color);
  const bg = parseColor(background);
  const mix = fg.map((c, i) => c * (1 - amount) + (bg[i] ?? 0) * amount);
  return `#${hex2(mix[0] ?? 0)}${hex2(mix[1] ?? 0)}${hex2(mix[2] ?? 0)}`;
}
