import { describe, expect, it } from 'vitest';
import {
  createInjectedScrubber,
  MIN_SCRUBBABLE_SECRET_LENGTH,
  prepareSecrets,
  ShortSecretError,
  scrubInjected,
} from '../secret-scrub';

const TOKEN = 'tok_12345678';

describe('scrubInjected (plan 07 D8)', () => {
  it('replaces a bound value with ‹secret:NAME›', () => {
    expect(scrubInjected(`value=${TOKEN}!`, { GITHUB_TOKEN: TOKEN })).toBe(
      'value=‹secret:GITHUB_TOKEN›!',
    );
  });

  it('falls back to redactString for an sk- token nobody bound', () => {
    const out = scrubInjected('key sk-ant-api03-abcdefghijklmnopqrstuvwxyz0123456789', {});
    expect(out).not.toContain('abcdefghijklmnopqrstuvwxyz0123456789');
  });
});

describe('createInjectedScrubber — carry buffer across chunks', () => {
  it('a value split across two chunks never reaches the output', () => {
    const s = createInjectedScrubber({ T: TOKEN });
    const out = [s.push('abc tok_1234'), s.push('5678 def'), s.flush()];
    expect(out.join('')).toBe('abc ‹secret:T› def');
    for (const chunk of out) expect(chunk).not.toContain('5678');
  });

  it('split across three chunks and at chunk edges', () => {
    const s = createInjectedScrubber({ T: TOKEN });
    const parts = ['tok', '_1234', '5678'];
    const out = parts.map((p) => s.push(p));
    out.push(s.flush());
    expect(out.join('')).toBe('‹secret:T›');
  });

  it('passes text through unchanged when nothing is bound', () => {
    const s = createInjectedScrubber({});
    expect(s.push('hello')).toBe('hello');
    expect(s.flush()).toBe('');
  });

  it(`refuses a bound value shorter than ${MIN_SCRUBBABLE_SECRET_LENGTH} characters`, () => {
    expect(() => createInjectedScrubber({ SHORT: 'abc1234' })).toThrow(ShortSecretError);
    expect(() => createInjectedScrubber({ SHORT: 'abc1234' })).toThrow(/SHORT/);
  });
});

describe('prepareSecrets (shared by one exec’s stdout and stderr)', () => {
  it('validates once and scrubs like the record form', () => {
    expect(() => prepareSecrets({ X: 'short' })).toThrow(ShortSecretError);
    const prepared = prepareSecrets({ GITHUB_TOKEN: TOKEN });
    const out = createInjectedScrubber(prepared);
    const err = createInjectedScrubber(prepared);
    expect(out.push(`a ${TOKEN} b`) + out.flush()).toBe('a ‹secret:GITHUB_TOKEN› b');
    expect(err.push('no secret here') + err.flush()).toBe('no secret here');
  });
});
