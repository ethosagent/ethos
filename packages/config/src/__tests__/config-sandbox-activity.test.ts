// Plan 08-sandbox-providers Task 1.5.1 — `execution.sandbox.activity.bufferLines`: default,
// round trip, and the clamp-with-warning that `idleMinutes` already has.

import { join } from 'node:path';
import { InMemorySecretsResolver, InMemoryStorage } from '@ethosagent/storage-fs';
import { describe, expect, it } from 'vitest';
import {
  configParseNotices,
  ethosDir,
  isSandboxConfigKey,
  parseConfigYaml,
  resolveSandbox,
  SANDBOX_ACTIVITY_BUFFER_LINES,
  SANDBOX_DEFAULTS,
  writeConfig,
} from '../index';

const base = ['provider: ollama', 'model: llama3.2', 'apiKey: sk', 'personality: p'];
const parse = (...lines: string[]) => {
  const cfg = parseConfigYaml([...base, ...lines].join('\n'));
  return { cfg, ...configParseNotices(cfg) };
};

describe('execution.sandbox.activity.bufferLines', () => {
  it('defaults to 500 with bounds 50-5000', () => {
    expect(SANDBOX_DEFAULTS.activityBufferLines).toBe(500);
    expect(SANDBOX_ACTIVITY_BUFFER_LINES).toEqual({ min: 50, max: 5000 });
    expect(resolveSandbox(undefined).activityBufferLines).toBe(500);
    const { cfg, warnings } = parse();
    expect(warnings).toEqual([]);
    expect(resolveSandbox(cfg.executionSandbox).activityBufferLines).toBe(500);
  });

  it('is a key the sandbox parser claims', () => {
    expect(isSandboxConfigKey('execution.sandbox.activity.bufferLines')).toBe(true);
  });

  it('parses an in-range value without a warning', () => {
    const { cfg, errors, warnings } = parse('execution.sandbox.activity.bufferLines: 1200');
    expect(errors).toEqual([]);
    expect(warnings).toEqual([]);
    expect(cfg.executionSandbox?.activity).toEqual({ bufferLines: 1200 });
    expect(resolveSandbox(cfg.executionSandbox).activityBufferLines).toBe(1200);
  });

  it.each([
    ['10', 50],
    ['9999', 5000],
  ])('clamps %s to %s with a warning naming the key', (raw, clamped) => {
    const { cfg, errors, warnings } = parse(`execution.sandbox.activity.bufferLines: ${raw}`);
    expect(errors).toEqual([]);
    expect(cfg.executionSandbox?.activity?.bufferLines).toBe(clamped);
    expect(resolveSandbox(cfg.executionSandbox).activityBufferLines).toBe(clamped);
    expect(warnings).toEqual([expect.stringContaining('execution.sandbox.activity.bufferLines')]);
  });

  it('drops a non-integer with a warning, so the default applies', () => {
    const { cfg, warnings } = parse('execution.sandbox.activity.bufferLines: lots');
    expect(cfg.executionSandbox?.activity).toBeUndefined();
    expect(resolveSandbox(cfg.executionSandbox).activityBufferLines).toBe(500);
    expect(warnings).toEqual([expect.stringContaining('execution.sandbox.activity.bufferLines')]);
  });

  it('survives parse -> writeConfig -> parse', async () => {
    const storage = new InMemoryStorage();
    const secrets = new InMemorySecretsResolver();
    await storage.mkdir(ethosDir());
    const { cfg } = parse('execution.sandbox.activity.bufferLines: 750');
    await writeConfig(storage, cfg, secrets);
    const raw = (await storage.read(join(ethosDir(), 'config.yaml'))) ?? '';
    expect(raw).toContain('execution.sandbox.activity.bufferLines: 750');
    const again = parseConfigYaml(raw);
    expect(again.executionSandbox?.activity).toEqual({ bufferLines: 750 });
    expect(configParseNotices(again).warnings).toEqual([]);
  });
});
