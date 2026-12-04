import { describe, expect, it } from 'vitest';
import { buildSafetyConfig } from '../config-builders';

// basis-existing-issues D6 (I-29): an invalid redactPatterns regex fails the
// personality load, named, instead of redactString silently skipping it at
// redaction time (it never throws; packages/safety/redact/src/index.ts).

describe('observability.redactPatterns validation', () => {
  it('an invalid regex in observability.redactPatterns refuses the personality with the pattern named', () => {
    expect(() =>
      buildSafetyConfig({ observability: { redactPatterns: ['ok-\\d+', '(unclosed'] } }),
    ).toThrow(/redactPatterns: invalid regex "\(unclosed"/);
  });

  it('valid patterns load unchanged', () => {
    const cfg = buildSafetyConfig({
      observability: { redactPatterns: ['ACME-\\d+', 'tok_[a-z]+'] },
    });
    expect(cfg.observability?.redactPatterns).toEqual(['ACME-\\d+', 'tok_[a-z]+']);
  });
});
