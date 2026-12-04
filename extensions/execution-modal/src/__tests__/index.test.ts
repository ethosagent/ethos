import { describe, expect, it } from 'vitest';
import { PROVIDER_NAME } from '../index';

describe('execution-modal', () => {
  it('exports its provider name', () => {
    expect(PROVIDER_NAME).toBe('modal');
  });
});
