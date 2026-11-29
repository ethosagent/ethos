import type { SandboxCapabilities } from '@ethosagent/types';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { contract } from '../index';

// Plan 08-sandbox-providers Task 0.10: the `executionSandbox` blocks of `config.get` and
// `config.update`, and the `execution.sandboxProviders` route. Zod strips unknown keys, so each
// assertion is a round trip: a field the schema forgot vanishes and fails the deep-equal.

function schemaOf(procedure: unknown, field: 'inputSchema' | 'outputSchema'): z.ZodType {
  const def = (procedure as { '~orpc'?: Record<string, unknown> })['~orpc'];
  const schema = def?.[field];
  if (!(schema instanceof z.ZodType)) throw new Error(`contract has no ${field}`);
  return schema;
}

function shapeField(schema: z.ZodType, key: string): z.ZodType {
  if (!(schema instanceof z.ZodObject)) throw new Error('not an object schema');
  const field = schema.shape[key];
  if (!(field instanceof z.ZodType)) throw new Error(`no field ${key}`);
  return field;
}

const getBlock = shapeField(schemaOf(contract.config.get, 'outputSchema'), 'executionSandbox');
const updateInput = schemaOf(contract.config.update, 'inputSchema');
const updateBlock = shapeField(updateInput, 'executionSandbox');
const providersOut = schemaOf(contract.execution.sandboxProviders, 'outputSchema');

const CAPS: SandboxCapabilities = {
  provider: 'fake',
  hibernate: 'memory',
  resumeIdentity: 'same',
  snapshotTtlMs: null,
  snapshot: true,
  egress: 'cidr+domain',
  egressLive: true,
  stdin: true,
  ports: 'tunnel',
  fork: false,
  gpu: false,
  regions: ['us', 'eu'],
  selfHosted: false,
  maxSessionMs: 3_600_000,
  idleBackstop: 'pause',
  credentialProxy: false,
};

describe('config.get executionSandbox', () => {
  it('round-trips every field, with env previews and never a raw value', () => {
    const value = {
      remote: 'sandbox',
      provider: 'e2b',
      for: { researcher: 'acme/cloud' },
      idleMinutes: 5,
      backstopExtraMinutes: 5,
      retainHours: 24,
      snapshotTtlHours: null,
      maxCostUsd: 2.5,
      egressAllow: ['github.com', '*.npmjs.org'],
      region: 'us-east-1',
      template: 'base',
      cpu: 2,
      memoryMb: 4096,
      envPreviews: { GITHUB_TOKEN: 'ghp_…abcd', EMPTY: null },
    };
    expect(getBlock.parse(value)).toEqual(value);
  });
});

describe('config.update executionSandbox', () => {
  it('accepts a sparse patch, null clears and a write-only env value', () => {
    const value = {
      remote: null,
      provider: 'e2b',
      for: { researcher: 'acme/cloud', engineer: null },
      idleMinutes: 10,
      maxCostUsd: null,
      egressAllow: ['github.com'],
      region: null,
      env: { GITHUB_TOKEN: 'ghp_new', OLD: null, KEEP: '' },
    };
    expect(updateBlock.parse(value)).toEqual(value);
    expect(updateInput.safeParse({ executionSandbox: { cpu: 8, memoryMb: 512 } }).success).toBe(
      true,
    );
  });

  it.each([
    { idleMinutes: 1 },
    { idleMinutes: 121 },
    { backstopExtraMinutes: 0 },
    { retainHours: -1 },
    { snapshotTtlHours: 0 },
    { maxCostUsd: 0 },
    { cpu: 9 },
    { cpu: 1.5 },
    { memoryMb: 511 },
    { remote: 'banana' },
    { env: { lower: 'x' } },
    { for: { 'bad id!': 'e2b' } },
    { egressAllow: ['ok.com', 'bad host'] },
  ])('refuses %j before it reaches a write', (block) => {
    expect(updateInput.safeParse({ executionSandbox: block }).success).toBe(false);
  });
});

describe('execution.sandboxProviders', () => {
  it('round-trips a catalog entry with its capabilities', () => {
    const value = [{ name: 'fake', available: true, capabilities: CAPS, source: 'dev' }];
    expect(providersOut.parse(value)).toEqual(value);
  });

  it('carries the non-list region modes', () => {
    for (const regions of ['unpinnable', 'operator'] as const) {
      const value = [
        {
          name: 'x',
          available: false,
          capabilities: { ...CAPS, regions },
          source: 'builtin',
        },
      ];
      expect(providersOut.parse(value)).toEqual(value);
    }
  });
});
