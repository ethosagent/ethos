import { describe, expect, it } from 'vitest';
import { canConfirmDestroy } from '../DestroyDialog';

describe('canConfirmDestroy', () => {
  it('needs the exact key', () => {
    expect(canConfirmDestroy('wrong', 'session:a', false, false)).toBe(false);
    expect(canConfirmDestroy('session:a ', 'session:a', false, false)).toBe(false);
    expect(canConfirmDestroy('session:a', 'session:a', false, false)).toBe(true);
  });

  it('a running goal also needs Force', () => {
    expect(canConfirmDestroy('goal:g', 'goal:g', true, false)).toBe(false);
    expect(canConfirmDestroy('goal:g', 'goal:g', true, true)).toBe(true);
    expect(canConfirmDestroy('nope', 'goal:g', true, true)).toBe(false);
  });
});
