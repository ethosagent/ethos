import { describe, expect, it } from 'vitest';
import { parseKeyCombo } from '../keysym';

describe('parseKeyCombo', () => {
  it.each([
    ['ctrl+s', ['ctrl+s']],
    ['Return', ['Return']],
    ['alt+F4', ['alt+F4']],
    ['shift+Tab', ['shift+Tab']],
    ['ctrl+alt+Delete', ['ctrl+alt+Delete']],
  ])('parses %s', (input, expected) => {
    expect(parseKeyCombo(input)).toEqual({ ok: true, argv: expected });
  });

  it('normalizes case and aliases to canonical keysyms', () => {
    expect(parseKeyCombo('CTRL+Shift+a')).toEqual({ ok: true, argv: ['ctrl+shift+a'] });
    expect(parseKeyCombo('enter')).toEqual({ ok: true, argv: ['Return'] });
    expect(parseKeyCombo('esc')).toEqual({ ok: true, argv: ['Escape'] });
    expect(parseKeyCombo('pagedown')).toEqual({ ok: true, argv: ['Page_Down'] });
  });

  it.each([
    'constructor+s',
    '__proto__+a',
    'toString+a',
    'hasOwnProperty+a',
    'toString',
    '__proto__',
  ])('refuses the Object.prototype name %s', (input) => {
    expect(parseKeyCombo(input)).toMatchObject({ ok: false });
  });

  it('accepts a space-separated sequence of combos as separate argv entries', () => {
    expect(parseKeyCombo('ctrl+a ctrl+c')).toEqual({ ok: true, argv: ['ctrl+a', 'ctrl+c'] });
  });

  it('refuses unknown tokens', () => {
    expect(parseKeyCombo('ctrl+bogus').ok).toBe(false);
    expect(parseKeyCombo('hyper+a').ok).toBe(false);
    expect(parseKeyCombo('').ok).toBe(false);
    expect(parseKeyCombo('ctrl+').ok).toBe(false);
  });

  it.each(['$(reboot)', 'a;b', '`id`', 'ctrl+a|b', '--window', '-h', 'a&&b', 'Return\nReturn'])(
    'refuses shell metacharacters and flag-like text: %j',
    (input) => {
      expect(parseKeyCombo(input).ok).toBe(false);
    },
  );

  it('refuses more than 4 modifiers and more than 8 combos', () => {
    expect(parseKeyCombo('ctrl+alt+shift+super+a').ok).toBe(true);
    expect(parseKeyCombo('ctrl+alt+shift+super+ctrl+a').ok).toBe(false);
    expect(parseKeyCombo('a a a a a a a a a').ok).toBe(false);
  });

  it('always returns an argv array of safe tokens, never a shell string', () => {
    const r = parseKeyCombo('ctrl+alt+Delete');
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(Array.isArray(r.argv)).toBe(true);
      for (const t of r.argv) expect(t).toMatch(/^[A-Za-z0-9_+]+$/);
    }
  });
});
