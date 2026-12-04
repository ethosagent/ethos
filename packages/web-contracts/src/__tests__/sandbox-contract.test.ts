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
      proxy: {
        GITHUB_TOKEN: {
          enabled: true,
          hosts: ['api.github.com'],
          header: 'Authorization',
          prefix: 'Bearer ',
          error: null,
        },
      },
      providers: { e2b: { domain: 'e2b.eu.example', template: null } },
      providerPreviews: { e2b: { apiKey: 'e2b…abcd' } },
      workloads: ['goals', 'chat'],
      trustedPlugins: ['acme'],
      probe: false,
      providerSettings: {
        'acme/cloud': [{ key: 'tier', label: 'Tier', kind: 'select', options: ['a', 'b'] }],
      },
      activity: { bufferLines: 500 },
      seed: {
        url: 'https://github.com/acme/app.git',
        ref: 'main',
        depth: 1,
        tokenSecretPreview: 'ghp_…abcd',
        reuseSnapshot: true,
      },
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

describe('config.update executionSandbox.providers (Task 1.2)', () => {
  it('accepts the E2B key write-only (blank keeps, null clears), domain and template', () => {
    for (const e2b of [
      { apiKey: 'e2b_new', domain: 'e2b.eu.example', template: 'agent:v2' },
      { apiKey: '', domain: null, template: null },
      { apiKey: null },
    ]) {
      const value = { providers: { e2b } };
      expect(updateBlock.parse(value)).toEqual(value);
    }
  });

  it.each([49, 5001, 1.5])('refuses activity.bufferLines %s', (bufferLines) => {
    expect(updateInput.safeParse({ executionSandbox: { activity: { bufferLines } } }).success).toBe(
      false,
    );
  });

  it.each([
    { e2b: { domain: 'not a host' } },
    { e2b: { domain: '*.e2b.app' } },
    { e2b: { region: 'eu' } },
    { modal: { region: 'x' } },
    { nope: { tokenId: 'x' } },
    { daytona: { target: 'ap' } },
    { 'fly-machines': { volumeSizeGb: '0' } },
    { agentcore: { acceptUnfilteredEgress: 'yes' } },
    { modal: { snapshotTtlHours: 'NaN' } },
  ])('refuses %j', (providers) => {
    expect(updateInput.safeParse({ executionSandbox: { providers } }).success).toBe(false);
  });
});

describe('config.update executionSandbox workloads and seed (Tasks 1.3, 1.4)', () => {
  it('accepts workloads, the seed block, a write-only token (blank keeps, null clears)', () => {
    for (const value of [
      { workloads: ['goals', 'evals', 'jobs', 'chat'] },
      { workloads: null },
      {
        seed: {
          url: 'git@github.com:a/b.git',
          ref: 'release/1.2',
          depth: 1000,
          tokenSecret: 'ghp_new',
          reuseSnapshot: false,
        },
      },
      { seed: { url: null, ref: null, depth: null, tokenSecret: null, reuseSnapshot: null } },
      { seed: { tokenSecret: '' } },
      { activity: { bufferLines: 50 } },
      { activity: { bufferLines: 5000 } },
      { activity: { bufferLines: null } },
    ]) {
      expect(updateBlock.parse(value)).toEqual(value);
    }
  });

  it.each([
    { workloads: [] },
    { workloads: ['tasks'] },
    { seed: { depth: 0 } },
    { seed: { depth: 1001 } },
    { seed: { depth: 1.5 } },
    { seed: { branch: 'main' } },
  ])('refuses %j', (block) => {
    expect(updateInput.safeParse({ executionSandbox: block }).success).toBe(false);
  });
});

const METRICS = {
  workspaces: 2,
  restores: 4,
  restoreP50Ms: 120,
  restoreP95Ms: 900,
  pauseRefusals: 1,
  downgrades: 1,
  seedSnapshots: 3,
};

describe('execution.sandboxProviders', () => {
  it('round-trips restore metrics (Task 1.6), null percentiles with no restore', () => {
    for (const metrics of [
      METRICS,
      { ...METRICS, restores: 0, restoreP50Ms: null, restoreP95Ms: null },
    ]) {
      const value = [
        {
          name: 'fake',
          available: true,
          capabilities: CAPS,
          declared: CAPS,
          trusted: true,
          probed: false,
          source: 'dev',
          offered: true,
          liveVerified: true,
          metrics,
        },
      ];
      expect(providersOut.parse(value)).toEqual(value);
    }
  });

  it('round-trips a catalog entry with its capabilities', () => {
    const value = [
      {
        name: 'fake',
        available: true,
        capabilities: CAPS,
        declared: CAPS,
        trusted: true,
        probed: false,
        source: 'dev',
        offered: true,
        liveVerified: true,
        metrics: METRICS,
      },
    ];
    expect(providersOut.parse(value)).toEqual(value);
  });

  it('carries the non-list region modes', () => {
    for (const regions of ['unpinnable', 'operator'] as const) {
      const value = [
        {
          name: 'x',
          available: false,
          capabilities: { ...CAPS, regions },
          declared: { ...CAPS, regions },
          trusted: true,
          probed: false,
          source: 'builtin',
          offered: true,
          liveVerified: false,
          metrics: METRICS,
        },
      ];
      expect(providersOut.parse(value)).toEqual(value);
    }
  });

  it('round-trips a plugin entry: probe, declared beside effective, settings and pricing (Wave 3)', () => {
    const value = [
      {
        name: 'acme/cloud',
        available: true,
        capabilities: { ...CAPS, hibernate: 'filesystem' },
        declared: { ...CAPS, hibernate: 'memory' },
        source: 'plugin',
        offered: true,
        liveVerified: false,
        trusted: true,
        probed: true,
        version: '1.0.0',
        probe: {
          provider: 'acme/cloud',
          version: '1.0.0',
          ranAt: 1,
          status: 'downgraded',
          findings: [
            { capability: 'hibernate', declared: 'memory', effective: 'filesystem', reason: 'r' },
          ],
        },
        settings: [{ key: 'token', label: 'Token', kind: 'secret' }],
        pricing: { vcpuSecondUsd: 0.1, gibSecondUsd: 0.01, source: 's', asOf: '2026-11-29' },
        unclaimedKeys: ['execution.sandbox.providers.acme/cloud.x'],
        metrics: METRICS,
      },
    ];
    expect(providersOut.parse(value)).toEqual(value);
  });
});
