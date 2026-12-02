import { join } from 'node:path';
import { InMemorySecretsResolver, InMemoryStorage } from '@ethosagent/storage-fs';
import { describe, expect, it } from 'vitest';
import {
  configParseNotices,
  type EthosConfig,
  EXPERIENCE_DEFAULTS,
  ethosDir,
  experienceEnabledFor,
  readRawConfig,
  resolveExperience,
  writeConfig,
} from '../index';

// `experience.*` — the experience flywheel's operator settings (plan experience-flywheel A6).
// Keys live in ~/.ethos/config.yaml, never on `PersonalityConfig`.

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
  return (await storage.read(join(ethosDir(), 'config.yaml'))) ?? '';
}

const ALL = [
  'experience.enabled: true',
  'experience.personalities: coder, sage',
  'experience.promotion: auto',
  'experience.maxReflectionsPerRun: 5',
  'experience.reflectMaxTokens: 600',
  'experience.playbookMaxChars: 3000',
  'experience.minConfidence: 0.85',
  'experience.model: haiku',
];

describe('experience config', () => {
  it('absent block → disabled, with the plan defaults', async () => {
    const cfg = await load([]);
    expect(cfg.experience).toBeUndefined();
    expect(resolveExperience(cfg)).toEqual({
      enabled: false,
      personalities: [],
      promotion: 'review',
      maxReflectionsPerRun: 3,
      reflectMaxTokens: 400,
      playbookMaxChars: 2000,
      minConfidence: 0.7,
    });
    expect(EXPERIENCE_DEFAULTS.enabled).toBe(false);
    expect(experienceEnabledFor(cfg, 'coder')).toBe(false);
  });

  it('parses every key', async () => {
    const cfg = await load(ALL);
    expect(resolveExperience(cfg)).toEqual({
      enabled: true,
      personalities: ['coder', 'sage'],
      promotion: 'auto',
      maxReflectionsPerRun: 5,
      reflectMaxTokens: 600,
      playbookMaxChars: 3000,
      minConfidence: 0.85,
      model: 'haiku',
    });
  });

  it('a blank model resolves to no model override', async () => {
    const cfg = await load(['experience.enabled: true', 'experience.model: ""']);
    expect(resolveExperience(cfg)).not.toHaveProperty('model');
  });

  it('personalities parses comma list, trims, drops empties', async () => {
    const cfg = await load(['experience.personalities: " coder ,, sage , "']);
    expect(cfg.experience?.personalities).toEqual(['coder', 'sage']);
    const empty = await load(['experience.personalities: ","']);
    expect(resolveExperience(empty).personalities).toEqual([]);
  });

  it.each([
    [
      'enabled and listed',
      ['experience.enabled: true', 'experience.personalities: coder'],
      'coder',
      true,
    ],
    [
      'enabled, not listed',
      ['experience.enabled: true', 'experience.personalities: coder'],
      'sage',
      false,
    ],
    [
      'disabled, listed',
      ['experience.enabled: false', 'experience.personalities: coder'],
      'coder',
      false,
    ],
    ['enabled, no list', ['experience.enabled: true'], 'coder', false],
  ])('experienceEnabledFor: %s', async (_name, lines, id, want) => {
    expect(experienceEnabledFor(await load(lines), id)).toBe(want);
  });

  it.each([
    ['0.2', 0.7, true],
    ['0', 0.7, true],
    ['0.7', 0.7, false],
    ['0.85', 0.85, false],
    ['1', 1, false],
  ])('minConfidence %s resolves to %s (notice: %s)', async (raw, want, notice) => {
    const cfg = await load([`experience.minConfidence: ${raw}`]);
    expect(resolveExperience(cfg).minConfidence).toBe(want);
    const floor = configParseNotices(cfg).warnings.filter((w) =>
      /experience\.minConfidence.*0\.7/.test(w),
    );
    expect(floor.length).toBe(notice ? 1 : 0);
  });

  it('resolveExperience floors a programmatic minConfidence too', () => {
    expect(resolveExperience({ experience: { minConfidence: 0.1 } }).minConfidence).toBe(0.7);
  });

  it.each([
    ['experience.enabled: yes', /experience\.enabled/],
    ['experience.promotion: manual', /experience\.promotion/],
    ['experience.maxReflectionsPerRun: 0', /experience\.maxReflectionsPerRun/],
    ['experience.maxReflectionsPerRun: 3 runs', /experience\.maxReflectionsPerRun/],
    ['experience.reflectMaxTokens: -1', /experience\.reflectMaxTokens/],
    ['experience.playbookMaxChars: 1.5', /experience\.playbookMaxChars/],
    ['experience.minConfidence: high', /experience\.minConfidence/],
    ['experience.minConfidence: 1.5', /experience\.minConfidence/],
    ['experience.minConfidence: 5', /experience\.minConfidence/],
    ['experience.personalities: "bad id!"', /experience\.personalities/],
  ])('rejects %s', async (line, re) => {
    await expect(load([line])).rejects.toThrow(re);
  });

  it('a parse → serialize round trip is byte-identical', async () => {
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
    expect(second.experience).toEqual(first.experience);
  });

  it('unknown experience.* key kept verbatim on write', async () => {
    const storage = await seed([...ALL, 'experience.somethingNew: 42']);
    const cfg = await readRawConfig(storage);
    if (!cfg) throw new Error('config did not parse');
    expect(cfg.experience).not.toHaveProperty('somethingNew');
    await writeConfig(storage, cfg, new InMemorySecretsResolver());
    expect((await fileOf(storage)).split('\n')).toContain('experience.somethingNew: 42');
  });

  it('clearing the block deletes its lines', async () => {
    const storage = await seed(ALL);
    const cfg = await readRawConfig(storage);
    if (!cfg) throw new Error('config did not parse');
    await writeConfig(storage, { ...cfg, experience: undefined }, new InMemorySecretsResolver());
    expect(await fileOf(storage)).not.toContain('experience.');
  });

  it('warns on an unknown experience.* key (a typo), pointing at the near miss', async () => {
    const cfg = await load(['experience.enabled: true', 'experience.reflectMaxToken: 300']);
    const warnings = configParseNotices(cfg).warnings.join('\n');
    expect(warnings).toMatch(/experience\.reflectMaxToken/);
    expect(warnings).toMatch(/experience\.reflectMaxTokens/);
  });

  it('stays silent when every experience.* key is known', async () => {
    const cfg = await load(ALL);
    expect(configParseNotices(cfg).warnings.filter((w) => w.includes('experience'))).toEqual([]);
  });
});
