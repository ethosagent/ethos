// Plan 08 FIX A and FIX B in config.yaml: both trust lists take canonical plugin ids only and refuse
// a raw one with a warning naming its canonical form (`pluginIdError`, packages/types);
// `execution.trustedExecutionPlugins` parses fail-closed and round-trips through the serializer.

import { describe, expect, it } from 'vitest';
import {
  configParseNotices,
  parseConfigYaml,
  resolveSandbox,
  sandboxProviderNameError,
} from '../index';
import { serializeConfigLines } from '../serialize';

const parse = (...lines: string[]) => {
  const cfg = parseConfigYaml(['provider: ollama', 'model: m', ...lines].join('\n'));
  return { cfg, ...configParseNotices(cfg) };
};

describe('trust lists refuse a non-canonical plugin id with its canonical form (FIX A)', () => {
  it('execution.sandbox.trustedPlugins', () => {
    const { cfg, warnings } = parse('execution.sandbox.trustedPlugins: Acme.IO_co, acme-io-co');
    expect(resolveSandbox(cfg.executionSandbox).trustedPlugins).toEqual(['acme-io-co']);
    expect(warnings).toContain(
      "execution.sandbox.trustedPlugins: invalid value 'Acme.IO_co' (must be a plugin id like 'acme' (lowercase, digits, '-'); its canonical form is 'acme-io-co'); ignored.",
    );
  });

  it('a provider name must carry the canonical id', () => {
    expect(sandboxProviderNameError('acme-io-co/cloud')).toBeNull();
    expect(sandboxProviderNameError('acme.io/cloud')).not.toBeNull();
    expect(sandboxProviderNameError('Acme/cloud')).not.toBeNull();
  });
});

describe('execution.trustedExecutionPlugins (FIX B)', () => {
  it('absent or empty trusts no plugin backend', () => {
    expect(parse().cfg.execution?.trustedExecutionPlugins).toBeUndefined();
    expect(parse('execution.trustedExecutionPlugins: ,').cfg.execution).toBeUndefined();
  });

  it('parses canonical ids, dedupes, and refuses a raw one with a hint', () => {
    const { cfg, warnings } = parse('execution.trustedExecutionPlugins: acme, Acme.IO_co, acme');
    expect(cfg.execution?.trustedExecutionPlugins).toEqual(['acme']);
    expect(warnings).toContain(
      "execution.trustedExecutionPlugins: invalid value 'Acme.IO_co' (must be a plugin id like 'acme' (lowercase, digits, '-'); its canonical form is 'acme-io-co'); ignored.",
    );
  });

  it('round-trips through the serializer', () => {
    const { cfg } = parse('execution.trustedExecutionPlugins: acme, beta');
    const out = serializeConfigLines(cfg).join('\n');
    expect(out).toContain('execution.trustedExecutionPlugins: acme,beta');
    expect(parseConfigYaml(out).execution?.trustedExecutionPlugins).toEqual(['acme', 'beta']);
  });
});
