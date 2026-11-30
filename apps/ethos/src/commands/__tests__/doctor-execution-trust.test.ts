// Plan 08 FIX B: `ethos doctor` shows each plugin execution backend as trusted or refused, with the
// gate's own reason, and nothing when no plugin registered one.

import type { EthosConfig } from '@ethosagent/config';
import { describe, expect, it } from 'vitest';
import { executionTrustLines } from '../doctor-sandbox';

const cfg = (trustedExecutionPlugins?: string[]) =>
  ({
    provider: 'ollama',
    model: 'm',
    ...(trustedExecutionPlugins ? { execution: { trustedExecutionPlugins } } : {}),
  }) as EthosConfig;
// biome-ignore lint/suspicious/noControlCharactersInRegex: strips the ANSI colour codes.
const plain = (lines: string[]) => lines.map((l) => l.replace(/\u001b\[[0-9;]*m/g, ''));

describe('executionTrustLines', () => {
  it('is silent with no plugin backend (built-ins are not listed)', () => {
    expect(executionTrustLines(cfg(), ['local', 'docker'])).toEqual([]);
  });

  it('names the refusal for an untrusted plugin backend and marks a trusted one', () => {
    const backends = ['local', 'acme-io-co/process', 'beta/vm'];
    expect(plain(executionTrustLines(cfg(['beta']), backends))).toEqual([
      "  ✗  exec backend: execution backend 'acme-io-co/process' comes from plugin 'acme-io-co', which is not in execution.trustedExecutionPlugins; add 'acme-io-co' to allow it (resolve refused)",
      '  ✓  exec backend: beta/vm trusted (execution.trustedExecutionPlugins)',
    ]);
  });
});
