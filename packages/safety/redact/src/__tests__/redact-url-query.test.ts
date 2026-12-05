import { describe, expect, it } from 'vitest';
import { detectSecrets, redactString } from '../index';

// A secret in a URL query string (`?token=…`, `&key=…`) has no token shape of its own, so the value is
// redacted by the parameter name. Added for the verifier-first goal export (an http check's URL).

describe('redactString: URL query secrets', () => {
  it.each(['token', 'key', 'password', 'secret', 'sig'])('redacts ?%s= and &%s=', (k) => {
    expect(redactString(`https://h.io/p?${k}=opaque9876`)).toBe(
      `https://h.io/p?${k}=[REDACTED:url-query-secret]`,
    );
    expect(redactString(`https://h.io/p?page=2&${k}=opaque9876&x=1`)).toBe(
      `https://h.io/p?page=2&${k}=[REDACTED:url-query-secret]&x=1`,
    );
  });

  it('is case-insensitive on the name and reports a detection', () => {
    expect(redactString('https://h.io/?Token=abc123xyz')).toContain('[REDACTED:url-query-secret]');
    expect(detectSecrets('https://h.io/?sig=abc123xyz')).toEqual([{ label: 'URL query secret' }]);
  });

  it('leaves other parameters, placeholders and bare words alone', () => {
    const keep = [
      'https://h.io/?page=2&sort=asc',
      'https://h.io/?monkey=banana',
      'https://h.io/?token=${secrets:T}',
      'the key=value pair in prose',
    ];
    for (const s of keep) expect(redactString(s)).toBe(s);
  });

  it('is idempotent', () => {
    const once = redactString('https://h.io/?token=opaque9876');
    expect(redactString(once)).toBe(once);
  });
});
