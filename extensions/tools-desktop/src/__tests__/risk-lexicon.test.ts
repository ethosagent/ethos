import { describe, expect, it } from 'vitest';
import { findRiskyTitleWord, findRiskyWord } from '../risk-lexicon';

describe('findRiskyWord', () => {
  it.each([
    ['Send', 'Send'],
    ['Pay now', 'Pay'],
    ['Place order', 'order'],
    ['Check out', 'Check out'],
    ['Checkout', 'Checkout'],
    ['Empty Trash', 'Empty Trash'],
    ['Confirm payment', 'Confirm payment'],
    ['Delete forever', 'Delete'],
    ['Sign document', 'Sign'],
    ['Uninstall', 'Uninstall'],
  ])('flags %s', (text, word) => {
    expect(findRiskyWord(text)).toBe(word);
  });

  it('counts "resend" (a re- prefixed verb) but not "sender" (the verb continues)', () => {
    expect(findRiskyWord('Resend')).toBe('Resend');
    expect(findRiskyWord('Sender: alice@example.com')).toBeNull();
  });

  it('respects word boundaries', () => {
    for (const text of ['border', 'postal code', 'ordering', 'payload']) {
      expect(findRiskyWord(text), text).toBeNull();
    }
  });

  it('does not flag harmless labels, including sign in and sign out', () => {
    for (const text of ['Cancel', 'OK', 'Save', 'Sign in', 'Sign out', 'Open file']) {
      expect(findRiskyWord(text), text).toBeNull();
    }
  });

  it('matches case-insensitively inside a longer OCR crop', () => {
    expect(findRiskyWord('Cancel   SEND   Discard')).toBe('SEND');
  });
});

describe('findRiskyTitleWord', () => {
  it('flags window titles that send or pay', () => {
    expect(findRiskyTitleWord('Compose — Mail')).toBe('Compose');
    expect(findRiskyTitleWord('Checkout - Shop')).toBe('Checkout');
    expect(findRiskyTitleWord('Payment details')).toBe('Payment');
  });

  it('leaves ordinary titles alone', () => {
    expect(findRiskyTitleWord('Untitled - Mousepad')).toBeNull();
    expect(findRiskyTitleWord('')).toBeNull();
  });
});
