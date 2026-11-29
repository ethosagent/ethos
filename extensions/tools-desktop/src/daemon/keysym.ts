// Key-combo parser for desktopd's `key` op. The output is an argv array handed
// to `xdotool key --clearmodifiers --` through execFile (never a shell), and
// every token is drawn from an allowlist, so nothing the model writes can
// reach xdotool as a flag or as shell syntax. Pinned by
// src/daemon/__tests__/keysym.test.ts.

export type KeyParse = { ok: true; argv: string[] } | { ok: false; error: string };

export const MAX_MODIFIERS = 4;
export const MAX_COMBOS = 8;

// Map, not a plain object: `constructor` / `__proto__` must not resolve through the prototype chain.
const MODIFIERS = new Map<string, string>([
  ['ctrl', 'ctrl'],
  ['control', 'ctrl'],
  ['alt', 'alt'],
  ['shift', 'shift'],
  ['super', 'super'],
]);

const NAMED_KEYS = [
  'Return',
  'KP_Enter',
  'Tab',
  'Escape',
  'BackSpace',
  'Delete',
  'Insert',
  'Home',
  'End',
  'Page_Up',
  'Page_Down',
  'Up',
  'Down',
  'Left',
  'Right',
  'space',
  'Menu',
  'minus',
  'plus',
  'equal',
  'comma',
  'period',
  'slash',
  'backslash',
  'semicolon',
  'apostrophe',
  'grave',
  'bracketleft',
  'bracketright',
  'Print',
  'Caps_Lock',
];

/** Lower-cased spelling → canonical xdotool keysym. */
const KEYS = new Map<string, string>();
for (const k of NAMED_KEYS) KEYS.set(k.toLowerCase(), k);
KEYS.set('enter', 'Return');
KEYS.set('esc', 'Escape');
KEYS.set('backspace', 'BackSpace');
KEYS.set('pageup', 'Page_Up');
KEYS.set('pagedown', 'Page_Down');
KEYS.set('del', 'Delete');
KEYS.set('ins', 'Insert');
KEYS.set('spacebar', 'space');

function canonicalKey(token: string): string | undefined {
  if (/^[A-Za-z0-9]$/.test(token)) return token;
  if (/^[Ff]([1-9]|1[0-9]|2[0-4])$/.test(token)) return `F${token.slice(1)}`;
  return KEYS.get(token.toLowerCase());
}

function parseCombo(combo: string): { ok: true; value: string } | { ok: false; error: string } {
  const tokens = combo.split('+');
  const key = tokens.pop();
  if (key === undefined || key === '') return { ok: false, error: `empty key in "${combo}"` };
  if (tokens.length > MAX_MODIFIERS) {
    return { ok: false, error: `more than ${MAX_MODIFIERS} modifiers in "${combo}"` };
  }
  const parts: string[] = [];
  for (const m of tokens) {
    const canon = MODIFIERS.get(m.toLowerCase());
    if (canon === undefined) return { ok: false, error: `unknown modifier "${m}"` };
    parts.push(canon);
  }
  const canonKey = canonicalKey(key);
  if (canonKey === undefined) return { ok: false, error: `unknown key "${key}"` };
  parts.push(canonKey);
  return { ok: true, value: parts.join('+') };
}

export function parseKeyCombo(input: string): KeyParse {
  const combos = input.trim().split(/ +/);
  if (combos.length === 0 || combos[0] === '') return { ok: false, error: 'empty key combo' };
  if (combos.length > MAX_COMBOS) {
    return { ok: false, error: `more than ${MAX_COMBOS} key combos` };
  }
  const argv: string[] = [];
  for (const c of combos) {
    const r = parseCombo(c);
    if (!r.ok) return r;
    argv.push(r.value);
  }
  return { ok: true, argv };
}
