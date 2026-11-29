// `sandboxProviderOptionsError` (plan 08 Tasks 3.4, 3.6): the shape check every plugin
// provider's declared settings and pricing pass before a registry accepts them.

import { describe, expect, it } from 'vitest';
import type { SandboxProviderSettingField } from '../sandbox-provider';
import { MAX_SANDBOX_RATE_USD, sandboxProviderOptionsError } from '../sandbox-provider-options';

const field = (f: Partial<SandboxProviderSettingField> = {}): SandboxProviderSettingField => ({
  key: 'endpoint',
  label: 'Endpoint',
  kind: 'string',
  ...f,
});
const pricing = {
  vcpuSecondUsd: 0.00001,
  gibSecondUsd: 0.000002,
  source: 'test',
  asOf: '2026-11-29',
};

describe('sandboxProviderOptionsError', () => {
  it('accepts no options, every kind, and a bounded rate', () => {
    expect(sandboxProviderOptionsError(undefined)).toBeNull();
    expect(
      sandboxProviderOptionsError({
        settings: [
          field(),
          field({ key: 'size', kind: 'number', min: 1, max: 8 }),
          field({ key: 'fast', kind: 'boolean' }),
          field({ key: 'tier', kind: 'select', options: ['a', 'b'] }),
          field({ key: 'token', kind: 'secret', help: 'Your API token' }),
        ],
        pricing,
      }),
    ).toBeNull();
  });

  it.each([
    [{ settings: [field({ key: '1bad' })] }, /setting key '1bad'/],
    [{ settings: [field({ key: 'a.b' })] }, /setting key 'a.b'/],
    [{ settings: [field({ label: '' })] }, /label must be a non-empty string/],
    [{ settings: [field({ kind: 'json' as never })] }, /kind must be one of/],
    [{ settings: [field({ kind: 'select' })] }, /needs 1-50 distinct options/],
    [{ settings: [field({ kind: 'select', options: ['a', 'a'] })] }, /distinct options/],
    [{ settings: [field({ options: ['a'] })] }, /not a select/],
    [{ settings: [field({ min: 1 })] }, /not a number/],
    [{ settings: [field({ kind: 'number', min: 5, max: 1 })] }, /min is above max/],
    [{ settings: [field({ kind: 'number', max: Number.NaN })] }, /finite/],
    [{ settings: [field(), field()] }, /declared twice/],
  ])('refuses a bad setting %#', (opts, why) => {
    expect(sandboxProviderOptionsError(opts)).toMatch(why);
  });

  it.each([
    [{ ...pricing, vcpuSecondUsd: -1 }, /vcpuSecondUsd/],
    [{ ...pricing, gibSecondUsd: Number.POSITIVE_INFINITY }, /gibSecondUsd/],
    [{ ...pricing, vcpuSecondUsd: MAX_SANDBOX_RATE_USD + 1 }, /vcpuSecondUsd/],
    [{ ...pricing, vcpuSecondUsd: Number.NaN }, /vcpuSecondUsd/],
    [{ ...pricing, source: '' }, /source/],
    [{ ...pricing, asOf: 'yesterday' }, /asOf/],
  ])('refuses an unbounded or malformed rate %#', (p, why) => {
    expect(sandboxProviderOptionsError({ pricing: p })).toMatch(why);
  });
});
