import { join } from 'node:path';
import { InMemorySecretsResolver, InMemoryStorage } from '@ethosagent/storage-fs';
import { describe, expect, it } from 'vitest';
import {
  configParseNotices,
  type EthosConfig,
  EVAL_SUITE_DEFAULTS,
  ethosDir,
  KNOWN_KEY_PREFIXES,
  readRawConfig,
  resolveEvalSuite,
  writeConfig,
} from '../index';

// `evalSuite.*` — the eval suite's scheduled runs (plan 02 F2, "Config surfaces").
// Operator settings: `PersonalityConfig` is untouched.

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

async function fileOf(storage: InMemoryStorage): Promise<string> {
  const src = await storage.read(join(ethosDir(), 'config.yaml'));
  if (src === null) throw new Error('config.yaml missing');
  return src;
}

/** Every `evalSuite.*` key, each set away from its default. */
const ALL = [
  'evalSuite.suites: engineer, reviewer',
  'evalSuite.maxConcurrency: 8',
  'evalSuite.nightly.enabled: true',
  'evalSuite.nightly.cron: 30 1 * * *',
  'evalSuite.nightly.samplePerPersonality: 20',
  'evalSuite.nightly.budgetUsd: 2.5',
  'evalSuite.weekly.enabled: true',
  'evalSuite.weekly.cron: 0 3 * * 6',
  'evalSuite.weekly.attempts: 3',
  'evalSuite.weekly.budgetUsd: 25',
  'evalSuite.public.swebenchVerified.enabled: true',
  'evalSuite.public.swebenchVerified.cron: 0 5 1 * *',
  'evalSuite.public.swebenchVerified.budgetUsd: 75',
  'evalSuite.public.swebenchVerified.registry: ghcr.io/acme/swebench',
  'evalSuite.public.swebenchVerified.graderWorkers: 2',
  'evalSuite.public.swebenchVerified.allowDockerSocket: true',
  'evalSuite.public.swebenchVerified.sample: 25',
  'evalSuite.alert.origin.platform: telegram',
  'evalSuite.alert.origin.chatId: -100123',
  'evalSuite.alert.origin.botKey: ops',
  'evalSuite.alert.onClean: true',
];

const PARSED_ALL = {
  suites: ['engineer', 'reviewer'],
  maxConcurrency: 8,
  nightly: { enabled: true, cron: '30 1 * * *', samplePerPersonality: 20, budgetUsd: 2.5 },
  weekly: { enabled: true, cron: '0 3 * * 6', attempts: 3, budgetUsd: 25 },
  public: {
    swebenchVerified: {
      enabled: true,
      cron: '0 5 1 * *',
      budgetUsd: 75,
      registry: 'ghcr.io/acme/swebench',
      graderWorkers: 2,
      allowDockerSocket: true,
      sample: 25,
    },
  },
  alert: { origin: { platform: 'telegram', chatId: '-100123', botKey: 'ops' }, onClean: true },
};

describe('evalSuite config', () => {
  it('is absent when no evalSuite.* key is set, and resolves to the plan defaults', async () => {
    const cfg = await load([]);
    expect(cfg.evalSuite).toBeUndefined();
    // Named literally: these are the values the plan's Config surfaces table decided.
    const defaults = {
      suites: ['engineer', 'researcher', 'reviewer'],
      maxConcurrency: 16,
      nightly: { enabled: false, cron: '0 2 * * *', samplePerPersonality: 40, budgetUsd: 3 },
      weekly: { enabled: false, cron: '0 2 * * 0', attempts: 2, budgetUsd: 40 },
      public: {
        swebenchVerified: {
          enabled: false,
          cron: '0 4 1 * *',
          budgetUsd: 100,
          registry: '',
          graderWorkers: 4,
          allowDockerSocket: false,
          sample: 50,
        },
      },
      alert: { origin: null, onClean: false },
    };
    expect(resolveEvalSuite(cfg)).toEqual(defaults);
    expect(EVAL_SUITE_DEFAULTS).toEqual(defaults);
  });

  it('parses every key', async () => {
    const cfg = await load(ALL);
    expect(cfg.evalSuite).toEqual(PARSED_ALL);
    expect(resolveEvalSuite(cfg)).toEqual(PARSED_ALL);
  });

  it('defaults only the keys that are absent', async () => {
    const cfg = await load(['evalSuite.nightly.enabled: true']);
    expect(cfg.evalSuite).toEqual({ nightly: { enabled: true } });
    const resolved = resolveEvalSuite(cfg);
    expect(resolved.nightly).toEqual({
      enabled: true,
      cron: '0 2 * * *',
      samplePerPersonality: 40,
      budgetUsd: 3,
    });
    expect(resolved.weekly.enabled).toBe(false);
    expect(resolved.alert.origin).toBeNull();
  });

  it('takes an origin without a bot key', async () => {
    const cfg = await load([
      'evalSuite.alert.origin.platform: slack',
      'evalSuite.alert.origin.chatId: C123',
    ]);
    expect(resolveEvalSuite(cfg).alert.origin).toEqual({ platform: 'slack', chatId: 'C123' });
  });

  it.each([
    ['evalSuite.maxConcurrency: 0', /evalSuite\.maxConcurrency/],
    ['evalSuite.maxConcurrency: 4 workers', /evalSuite\.maxConcurrency/],
    ['evalSuite.nightly.enabled: maybe', /evalSuite\.nightly\.enabled/],
    ['evalSuite.nightly.cron: every night', /evalSuite\.nightly\.cron/],
    ['evalSuite.nightly.samplePerPersonality: -1', /evalSuite\.nightly\.samplePerPersonality/],
    ['evalSuite.nightly.budgetUsd: 0', /evalSuite\.nightly\.budgetUsd/],
    ['evalSuite.weekly.attempts: 0', /evalSuite\.weekly\.attempts/],
    ['evalSuite.weekly.budgetUsd: 3usd', /evalSuite\.weekly\.budgetUsd/],
    ['evalSuite.public.swebenchVerified.graderWorkers: 0', /graderWorkers/],
    ['evalSuite.public.swebenchVerified.sample: -1', /swebenchVerified\.sample/],
    ['evalSuite.public.swebenchVerified.allowDockerSocket: yes', /allowDockerSocket/],
    ['evalSuite.public.swebenchVerified.enabled: yes', /swebenchVerified\.enabled/],
    ['evalSuite.alert.onClean: 1', /evalSuite\.alert\.onClean/],
    ['evalSuite.suites: ../etc', /evalSuite\.suites/],
    ['evalSuite.suites: ""', /evalSuite\.suites/],
    ['evalSuite.alert.origin.platform: telegram', /evalSuite\.alert\.origin/],
    ['evalSuite.alert.origin.botKey: ops', /evalSuite\.alert\.origin/],
  ])('refuses %s', async (line, re) => {
    await expect(load([line])).rejects.toThrow(re);
  });

  it('a parse → serialize round trip keeps every key, byte-identical on the second pass', async () => {
    const storage = await seed(ALL);
    const first = await readRawConfig(storage);
    if (!first) throw new Error('config did not parse');
    await writeConfig(storage, first, new InMemorySecretsResolver());
    const canonical = await fileOf(storage);
    for (const line of ALL) expect(canonical.split('\n')).toContain(line);

    const second = await readRawConfig(storage);
    if (!second) throw new Error('written config did not parse');
    await writeConfig(storage, second, new InMemorySecretsResolver());
    expect(await fileOf(storage)).toBe(canonical);
    expect(second.evalSuite).toEqual(PARSED_ALL);
  });

  it('round-trips an explicitly empty registry', async () => {
    const storage = await seed(['evalSuite.public.swebenchVerified.registry: ""']);
    const cfg = await readRawConfig(storage);
    if (!cfg) throw new Error('null');
    expect(cfg.evalSuite).toEqual({ public: { swebenchVerified: { registry: '' } } });
    await writeConfig(storage, cfg, new InMemorySecretsResolver());
    expect((await fileOf(storage)).split('\n')).toContain(
      'evalSuite.public.swebenchVerified.registry: ""',
    );
  });

  it('round-trips registry and chatId values with surrounding whitespace or quotes', async () => {
    for (const value of [' lead', 'trail ', '"quoted"', "it's", 'say "hi" ', '\\back']) {
      const storage = await seed([]);
      await writeConfig(
        storage,
        {
          provider: 'anthropic',
          model: 'm',
          apiKey: 'sk',
          personality: 'researcher',
          evalSuite: {
            public: { swebenchVerified: { registry: value } },
            alert: { origin: { platform: 'slack', chatId: value } },
          },
        },
        new InMemorySecretsResolver(),
      );
      const back = await readRawConfig(storage);
      expect(back?.evalSuite?.public?.swebenchVerified?.registry, JSON.stringify(value)).toBe(
        value,
      );
      expect(back?.evalSuite?.alert?.origin?.chatId, JSON.stringify(value)).toBe(value);
    }
  });

  it('writes nothing for a block the operator never set', async () => {
    const storage = await seed([]);
    const cfg = await readRawConfig(storage);
    if (!cfg) throw new Error('null');
    await writeConfig(storage, cfg, new InMemorySecretsResolver());
    expect(await fileOf(storage)).not.toContain('evalSuite.');
  });

  it('is a known key family, and stays silent when every key is known', async () => {
    expect(KNOWN_KEY_PREFIXES).toContain('evalSuite.');
    const cfg = await load(ALL);
    expect(configParseNotices(cfg).warnings.filter((w) => w.includes('evalSuite'))).toEqual([]);
  });

  it('notices an unknown evalSuite.* key, pointing at the near miss', async () => {
    const cfg = await load(['evalSuite.nightly.budgetUs: 3']);
    const warnings = configParseNotices(cfg).warnings.join('\n');
    expect(warnings).toMatch(/evalSuite\.nightly\.budgetUs\b/);
  });
});
