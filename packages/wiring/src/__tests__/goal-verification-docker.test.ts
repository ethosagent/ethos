import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ReviewGoalStore } from '@ethosagent/goal-store/review';
import { InMemoryStorage } from '@ethosagent/storage-fs';
import type { Logger } from '@ethosagent/types';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// Why this test exists: the lazy docker sandbox is the one place the `--storage-opt` probe happens
// (task D4 carry: "probe once, expose a no disk cap note, size limits from config"). Docker itself is
// stubbed; what is pinned is WHEN the probe runs, how often, and what reaches DockerCheckSandbox.

const h = vi.hoisted(() => ({
  available: true,
  quota: 8192 as number | undefined,
  probes: 0,
  availabilityChecks: 0,
  backendArgs: [] as unknown[],
  sandboxArgs: [] as unknown[],
}));

vi.mock('@ethosagent/execution-docker', () => ({
  DockerExecutionBackend: class {
    constructor(args: unknown) {
      h.backendArgs.push(args);
    }
    async isAvailable() {
      h.availabilityChecks++;
      return h.available;
    }
    async resolveDiskQuotaMb() {
      h.probes++;
      return h.quota;
    }
  },
}));

vi.mock('@ethosagent/goal-verifier', async (orig) => {
  const real = await orig<typeof import('@ethosagent/goal-verifier')>();
  return {
    ...real,
    DockerCheckSandbox: class {
      constructor(args: unknown) {
        h.sandboxArgs.push(args);
      }
      async isAvailable() {
        return true;
      }
    },
  };
});

import { createGoalVerification, type GoalVerificationInput } from '../goal-verification';

const IMG = `img@sha256:${'b'.repeat(64)}`;
const warns: string[] = [];
const logger: Logger = {
  debug: () => {},
  info: () => {},
  warn: (m: string) => {
    warns.push(m);
  },
  error: () => {},
  child() {
    return logger;
  },
};

let dataDir: string;
beforeEach(async () => {
  dataDir = await mkdtemp(join(tmpdir(), 'goal-verif-docker-'));
  Object.assign(h, { available: true, quota: 8192, probes: 0, availabilityChecks: 0 });
  h.backendArgs.length = 0;
  h.sandboxArgs.length = 0;
  warns.length = 0;
});
afterEach(async () => {
  await rm(dataDir, { recursive: true, force: true });
});

async function compose(verifier: Record<string, unknown> = {}) {
  const i: GoalVerificationInput = {
    config: {
      provider: 'anthropic',
      apiKey: 'k',
      model: 'm',
      goals: { verifier: { mode: 'optional', image: IMG, ...verifier } },
    },
    dataDir,
    storage: new InMemoryStorage(),
    goalStore: new ReviewGoalStore(':memory:'),
    usageMeter: { meter: (p) => p },
    llmFor: async () => {
      throw new Error('no judge');
    },
    llmForProvider: async () => {
      throw new Error('no judge');
    },
    mainLlm: {} as GoalVerificationInput['mainLlm'],
    workerModelFamilies: () => new Set(['anthropic']),
    executionPostureFor: () => undefined,
    workdirFor: () => '/work',
    secrets: {} as GoalVerificationInput['secrets'],
    logger,
    runner: () => {
      throw new Error('unused');
    },
    defaultPersonalityId: 'p',
  };
  const v = await createGoalVerification(i);
  if (!v) throw new Error('composed nothing');
  return v;
}

describe('the lazy docker check sandbox', () => {
  it('composing builds nothing: no daemon contact until first use', async () => {
    await compose();
    expect(h.availabilityChecks).toBe(0);
    expect(h.probes).toBe(0);
    expect(h.sandboxArgs).toHaveLength(0);
  });

  it('probes --storage-opt once, however many times it is asked', async () => {
    const v = await compose();
    await v.dockerAvailable();
    await v.dockerAvailable();
    expect(await v.diskCapNote()).toBeNull();
    expect(h.probes).toBe(1);
    expect(h.sandboxArgs).toHaveLength(1);
  });

  it('a daemon that cannot enforce a disk cap yields the no disk cap note and an uncapped sandbox', async () => {
    h.quota = undefined;
    const v = await compose();
    await v.dockerAvailable();
    expect(await v.diskCapNote()).toMatch(/^No disk cap: /);
    expect(h.sandboxArgs[0]).toMatchObject({ diskMb: 0 });
  });

  it('diskMb: 0 means no quota is asked for and no note is shown', async () => {
    const v = await compose({ diskMb: 0 });
    await v.dockerAvailable();
    expect(h.probes).toBe(0);
    expect(await v.diskCapNote()).toBeNull();
  });

  it('an unreachable daemon is not cached: the next call probes again', async () => {
    h.available = false;
    const v = await compose();
    expect(await v.dockerAvailable()).toBe(false);
    expect(await v.diskCapNote()).toBeNull();
    h.available = true;
    expect(await v.dockerAvailable()).toBe(true);
    expect(h.sandboxArgs).toHaveLength(1);
  });

  it('sizes the sandbox from config: memory, quota, image, limits in ms', async () => {
    h.quota = 4096; // a real daemon answers with the configured size when it can enforce it
    const v = await compose({
      memoryMb: 1024,
      diskMb: 4096,
      limits: { fileBytes: 2048, utilityTimeoutSec: 7, preludeTimeoutSec: 9, cpTimeoutSec: 11 },
    });
    await v.dockerAvailable();
    expect(h.backendArgs[0]).toMatchObject({
      config: { memoryMb: 1024, diskMb: 4096, images: { default: IMG } },
    });
    expect(h.sandboxArgs[0]).toMatchObject({
      memoryMb: 1024,
      diskMb: 4096,
      image: IMG,
      ethosHome: dataDir,
      stagingRoot: join(dataDir, 'goals', 'staging'),
      limits: {
        fileBytes: 2048,
        utilityTimeoutMs: 7000,
        preludeTimeoutMs: 9000,
        cpTimeoutMs: 11000,
      },
    });
    const a = h.sandboxArgs[0] as { uid: number; gid: number };
    expect(a.uid).toBeGreaterThan(0);
    expect(a.gid).toBeGreaterThan(0);
  });
});
