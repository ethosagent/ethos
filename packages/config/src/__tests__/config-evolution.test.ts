import { join } from 'node:path';
import { InMemorySecretsResolver, InMemoryStorage } from '@ethosagent/storage-fs';
import { describe, expect, it } from 'vitest';
import {
  configParseNotices,
  type EthosConfig,
  EVOLUTION_DEFAULTS,
  ethosDir,
  readRawConfig,
  resolveEvolution,
  writeConfig,
} from '../index';

// `evolution.*` — harness evolution (plan 05 Task C5). Operator settings, not identity:
// `PersonalityConfig` is untouched. Off by default; a personality participates only when listed.

const BASE = ['provider: anthropic', 'model: m', 'apiKey: sk', 'personality: researcher'];

async function seed(lines: string[]): Promise<InMemoryStorage> {
  const storage = new InMemoryStorage();
  await storage.mkdir(ethosDir());
  await storage.write(join(ethosDir(), 'config.yaml'), `${[...BASE, ...lines].join('\n')}\n`);
  return storage;
}

async function load(lines: string[]): Promise<EthosConfig> {
  const cfg = await readRawConfig(await seed(lines));
  if (!cfg) throw new Error('readRawConfig returned null');
  return cfg;
}

describe('evolution config', () => {
  it('is absent when no evolution.* key is set, and resolves to the plan defaults', async () => {
    const cfg = await load([]);
    expect(cfg.evolution).toBeUndefined();
    expect(resolveEvolution(cfg)).toEqual({
      enabled: false,
      personalities: [],
      evalMode: 'dry',
      mutatorModel: '',
      maxGenerations: 5,
      childrenPerGeneration: 2,
      smokeTasks: 5,
      maxTrainTasks: 40,
      maxCostUsdPerGeneration: 2,
      maxCostUsdPerRun: 10,
      patience: 3,
      heldout: {
        perRun: 2,
        maxQueriesPerVersion: 20,
        minDelta: 0.03,
        minVerifiedShare: 0.7,
        maxCostRatio: 1.25,
      },
    });
    expect(EVOLUTION_DEFAULTS.enabled).toBe(false);
  });

  it('parses every key, including the nested heldout block and the personality list', async () => {
    const cfg = await load([
      'evolution.enabled: true',
      'evolution.personalities: coder, sage',
      'evolution.evalMode: dry',
      'evolution.mutatorModel: claude-haiku',
      'evolution.maxGenerations: 3',
      'evolution.childrenPerGeneration: 1',
      'evolution.smokeTasks: 4',
      'evolution.maxTrainTasks: 10',
      'evolution.maxCostUsdPerGeneration: 0.5',
      'evolution.maxCostUsdPerRun: 1.5',
      'evolution.patience: 2',
      'evolution.heldout.perRun: 1',
      'evolution.heldout.maxQueriesPerVersion: 7',
      'evolution.heldout.minDelta: 0.05',
      'evolution.heldout.minVerifiedShare: 0.5',
      'evolution.heldout.maxCostRatio: 1.5',
    ]);
    expect(resolveEvolution(cfg)).toEqual({
      enabled: true,
      personalities: ['coder', 'sage'],
      evalMode: 'dry',
      mutatorModel: 'claude-haiku',
      maxGenerations: 3,
      childrenPerGeneration: 1,
      smokeTasks: 4,
      maxTrainTasks: 10,
      maxCostUsdPerGeneration: 0.5,
      maxCostUsdPerRun: 1.5,
      patience: 2,
      heldout: {
        perRun: 1,
        maxQueriesPerVersion: 7,
        minDelta: 0.05,
        minVerifiedShare: 0.5,
        maxCostRatio: 1.5,
      },
    });
  });

  it.each([
    ['evolution.enabled: maybe', /evolution\.enabled/],
    ['evolution.evalMode: fast', /evolution\.evalMode/],
    ['evolution.maxGenerations: 0', /evolution\.maxGenerations/],
    ['evolution.maxGenerations: 2x', /evolution\.maxGenerations/],
    ['evolution.maxCostUsdPerRun: -1', /evolution\.maxCostUsdPerRun/],
    ['evolution.heldout.minDelta: 2', /evolution\.heldout\.minDelta/],
    ['evolution.heldout.minVerifiedShare: 1.5', /evolution\.heldout\.minVerifiedShare/],
    ['evolution.personalities: ../etc', /evolution\.personalities/],
  ])('refuses %s', async (line, re) => {
    await expect(load([line])).rejects.toThrow(re);
  });

  it('round-trips through writeConfig without inventing keys', async () => {
    const storage = await seed(['evolution.enabled: true', 'evolution.personalities: coder']);
    const cfg = await readRawConfig(storage);
    if (!cfg) throw new Error('null');
    await writeConfig(storage, cfg, new InMemorySecretsResolver());
    const src = await storage.read(join(ethosDir(), 'config.yaml'));
    expect(src).toContain('evolution.enabled: true');
    expect(src).toContain('evolution.personalities: coder');
    expect(src).not.toContain('evolution.maxGenerations');
  });

  it('warns on an unknown evolution.* key (a typo), pointing at the near miss', async () => {
    const cfg = await load(['evolution.enabled: true', 'evolution.maxCostUsdPerRn: 3']);
    const warnings = configParseNotices(cfg).warnings.join('\n');
    expect(warnings).toMatch(/evolution\.maxCostUsdPerRn/);
    expect(warnings).toMatch(/evolution\.maxCostUsdPerRun/);
  });

  it('stays silent when every evolution.* key is known', async () => {
    const cfg = await load(['evolution.enabled: true', 'evolution.heldout.minDelta: 0.1']);
    expect(configParseNotices(cfg).warnings.filter((w) => w.includes('evolution'))).toEqual([]);
  });
});
