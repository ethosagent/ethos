import { describe, expect, it } from 'vitest';
import { clipText } from '../act/text-limits';

describe('clipText', () => {
  it('keeps short text and cuts long text', () => {
    expect(clipText('abc', 5)).toBe('abc');
    expect(clipText('abcdef', 3)).toBe('abc');
  });
});
