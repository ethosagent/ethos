import { describe, expect, it } from 'vitest';
import { isTypingTarget, keyAction } from '../keymap';

const idle = { tourRunning: false };
const touring = { tourRunning: true };
const k = (key: string, extra: Record<string, unknown> = {}) => ({ key, ...extra });

describe('keyAction table (NV-1, NV-3, TR-4)', () => {
  it('maps the global keys', () => {
    expect(keyAction(k('/'), idle)).toBe('focusSearch');
    expect(keyAction(k('k', { metaKey: true }), idle)).toBe('focusSearch');
    expect(keyAction(k('k', { ctrlKey: true }), idle)).toBe('focusSearch');
    expect(keyAction(k('t'), idle)).toBe('startTour');
    expect(keyAction(k('+'), idle)).toBe('zoomIn');
    expect(keyAction(k('='), idle)).toBe('zoomIn');
    expect(keyAction(k('-'), idle)).toBe('zoomOut');
    expect(keyAction(k('0'), idle)).toBe('fit');
    expect(keyAction(k('r'), idle)).toBe('reset');
    expect(keyAction(k('d'), idle)).toBe('toggleDepth');
    expect(keyAction(k('?'), idle)).toBe('showHints');
    expect(keyAction(k('Escape'), idle)).toBe('esc');
  });

  it('steps the tour with arrows and brackets only while a tour runs', () => {
    expect(keyAction(k('ArrowRight'), touring)).toBe('tourNext');
    expect(keyAction(k(']'), touring)).toBe('tourNext');
    expect(keyAction(k('ArrowLeft'), touring)).toBe('tourBack');
    expect(keyAction(k('['), touring)).toBe('tourBack');
    expect(keyAction(k('ArrowRight'), idle)).toBeNull();
    expect(keyAction(k('['), idle)).toBeNull();
  });

  it('does not restart a running tour with t', () => {
    expect(keyAction(k('t'), touring)).toBeNull();
  });

  it('leaves browser shortcuts alone (ctrl/meta/alt combos)', () => {
    expect(keyAction(k('-', { ctrlKey: true }), idle)).toBeNull();
    expect(keyAction(k('0', { metaKey: true }), idle)).toBeNull();
    expect(keyAction(k('r', { metaKey: true }), idle)).toBeNull();
    expect(keyAction(k('d', { altKey: true }), idle)).toBeNull();
  });

  it('returns null for unmapped keys', () => {
    expect(keyAction(k('x'), idle)).toBeNull();
    expect(keyAction(k('Enter'), idle)).toBeNull();
  });
});

describe('input guard', () => {
  it('ignores keys typed into an input, textarea, select or contenteditable', () => {
    for (const target of [
      { tagName: 'INPUT' },
      { tagName: 'textarea' },
      { tagName: 'SELECT' },
      { tagName: 'DIV', isContentEditable: true },
    ]) {
      expect(isTypingTarget(target)).toBe(true);
      expect(keyAction(k('t', { target }), idle)).toBeNull();
      expect(keyAction(k('ArrowRight', { target }), touring)).toBeNull();
      expect(keyAction(k('/', { target }), idle)).toBeNull();
    }
  });

  it('still lets Escape and Cmd/Ctrl+K through from an input (Esc clears the search)', () => {
    const target = { tagName: 'INPUT' };
    expect(keyAction(k('Escape', { target }), idle)).toBe('esc');
    expect(keyAction(k('k', { metaKey: true, target }), idle)).toBe('focusSearch');
  });

  it('does not treat a button or a missing target as typing', () => {
    expect(isTypingTarget({ tagName: 'BUTTON' })).toBe(false);
    expect(isTypingTarget(null)).toBe(false);
    expect(isTypingTarget(undefined)).toBe(false);
    expect(keyAction(k('t', { target: { tagName: 'BUTTON' } }), idle)).toBe('startTour');
  });
});
