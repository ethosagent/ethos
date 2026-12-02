import { redactCaseText } from '@ethosagent/learning-inbox';
import { describe, expect, it } from 'vitest';
import { evidenceOf } from '../text-signals';

describe('evidenceOf', () => {
  it('uses the one redaction policy (redactCaseText), then caps at 200 chars', () => {
    const dirty = `use sk-ant-api03-AbCdEfGhIjKlMnOpQrStUvWxYz0123456789 for jane@example.com ${'x'.repeat(300)}`;
    expect(evidenceOf(dirty)).toBe(redactCaseText(dirty).slice(0, 200));
    expect(evidenceOf(dirty)).not.toContain('jane@example.com');
    expect(evidenceOf(dirty).length).toBeLessThanOrEqual(200);
  });
});
