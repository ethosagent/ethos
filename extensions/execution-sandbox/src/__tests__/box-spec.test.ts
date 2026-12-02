import { describe, expect, it } from 'vitest';
import { boxSpec } from '../box-spec';
import { BASE_SPEC } from './manager-helpers';

const input = { ...BASE_SPEC, deploymentId: 'dep-1' };

describe('boxSpec archiveAfterMs (plan sandbox-closeout T6)', () => {
  it('carries archiveAfterMs when the manager spec sets it', () => {
    expect(boxSpec('goal:g1', { ...input, archiveAfterMs: 3_600_000 }).archiveAfterMs).toBe(
      3_600_000,
    );
  });

  it('omits the key entirely when unset', () => {
    expect('archiveAfterMs' in boxSpec('goal:g1', input)).toBe(false);
  });
});
