import { afterEach, describe, expect, it, vi } from 'vitest';

// A nightly that skips on the weekly day (R22) must never touch credentials:
// `wiringConfigFor` is resolved inside the run closure, not before it. Here
// `readKeys` (the secret read in `withRotation`) throws; the skip output must
// still come back.
vi.mock('@ethosagent/config', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@ethosagent/config')>();
  return {
    ...actual,
    readKeys: async () => {
      throw new Error('secrets must not be read on a skip day');
    },
  };
});

import type { EthosConfig } from '@ethosagent/config';
import { buildSystemTaskHandlers } from '../wiring';

const config: EthosConfig = {
  provider: 'anthropic',
  model: 'm',
  apiKey: 'sk',
  personality: 'researcher',
  evalSuite: { nightly: { enabled: true }, weekly: { enabled: true } },
};

describe('eval-nightly handler', () => {
  afterEach(() => vi.useRealTimers());

  it('returns the skip output on the weekly day without resolving the wiring config', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(2026, 11, 6, 2, 0, 0)); // Sunday, local
    const out = await buildSystemTaskHandlers(config)['eval-nightly']?.({} as never); // the handler ignores its job
    expect(out?.output).toMatch(/skipped/i);
  });
});
