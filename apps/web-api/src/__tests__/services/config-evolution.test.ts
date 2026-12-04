import { join } from 'node:path';
import { EVOLUTION_DEFAULTS, parseConfigYaml, resolveEvolution } from '@ethosagent/config';
import { InMemorySecretsResolver, InMemoryStorage } from '@ethosagent/storage-fs';
import { EVOLUTION_CONFIG_DEFAULTS } from '@ethosagent/web-contracts';
import { beforeEach, describe, expect, it } from 'vitest';
import { ConfigRepository } from '../../repositories/config.repository';
import { ConfigService } from '../../services/config.service';

// plan 05 Task F4: `evolution.*` through `config.get` / `config.update` (the one writer the Settings
// pane and the personality editor switch use), and what the loader reads back.

const DATA = '/ethos';
const BASE =
  'provider: anthropic\nmodel: claude-opus-4-7\napiKey: sk-anthropic-1234567890abcdef\npersonality: researcher\n';

describe('ConfigService evolution.*', () => {
  let storage: InMemoryStorage;
  let service: ConfigService;

  beforeEach(async () => {
    storage = new InMemoryStorage();
    const secrets = new InMemorySecretsResolver();
    await storage.mkdir(DATA);
    await storage.write(join(DATA, 'config.yaml'), BASE);
    service = new ConfigService({
      config: new ConfigRepository({ dataDir: DATA, storage, secrets }),
      secrets,
    });
  });

  it("defaults match the loader's", () => {
    expect(EVOLUTION_CONFIG_DEFAULTS).toEqual(EVOLUTION_DEFAULTS);
  });

  it('an absent block reads as the documented defaults', async () => {
    expect((await service.get()).evolution).toEqual({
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
  });

  it('round-trips every key and the loader reads them back', async () => {
    await service.update({
      evolution: {
        enabled: true,
        personalities: ['coder', 'sage'],
        evalMode: 'dry',
        mutatorModel: 'haiku',
        maxGenerations: 7,
        childrenPerGeneration: 3,
        smokeTasks: 4,
        maxTrainTasks: 30,
        maxCostUsdPerGeneration: 1.5,
        maxCostUsdPerRun: 8,
        patience: 2,
        heldout: {
          perRun: 1,
          maxQueriesPerVersion: 9,
          minDelta: 0.05,
          minVerifiedShare: 0.5,
          maxCostRatio: 1.5,
        },
      },
    });
    const written = (await storage.read(join(DATA, 'config.yaml'))) ?? '';
    expect(written).toContain('evolution.enabled: true');
    expect(written).toContain('evolution.personalities: coder,sage');
    expect(written).toContain('evolution.heldout.minDelta: 0.05');
    const r = (await service.get()).evolution;
    expect(r).toMatchObject({ enabled: true, personalities: ['coder', 'sage'], maxGenerations: 7 });
    expect(r.heldout.maxQueriesPerVersion).toBe(9);
    // The loader (what `ethos harness` and the web service read) agrees.
    const loaded = resolveEvolution(parseConfigYaml(written));
    expect(loaded.personalities).toEqual(['coder', 'sage']);
    expect(loaded.heldout.minVerifiedShare).toBe(0.5);
  });

  it('the editor switch writes the whole list; null or [] clears the key', async () => {
    await service.update({ evolution: { personalities: ['coder'] } });
    await service.update({ evolution: { personalities: ['coder', 'sage'] } });
    expect((await service.get()).evolution.personalities).toEqual(['coder', 'sage']);
    await service.update({ evolution: { personalities: [] } });
    expect(await storage.read(join(DATA, 'config.yaml'))).not.toContain('evolution.personalities');
    expect((await service.get()).evolution.personalities).toEqual([]);
  });

  it('null clears one key so its default applies again', async () => {
    await service.update({ evolution: { patience: 9, enabled: true } });
    await service.update({ evolution: { patience: null } });
    const r = (await service.get()).evolution;
    expect(r.patience).toBe(3);
    expect(r.enabled).toBe(true);
  });
});
