import { join } from 'node:path';
import { loadConfigStrict } from '@ethosagent/config';
import { InMemorySecretsResolver, InMemoryStorage } from '@ethosagent/storage-fs';
import { beforeEach, describe, expect, it } from 'vitest';
import { ConfigRepository } from '../../repositories/config.repository';
import { ConfigService, type ConfigUpdateInput } from '../../services/config.service';

const DATA = '/data';

// Pared-down fixtures of config.service.test.ts: the in-memory data dir the repository writes to.
let storage: InMemoryStorage;
let secrets: InMemorySecretsResolver;
let service: ConfigService;

beforeEach(async () => {
  storage = new InMemoryStorage();
  secrets = new InMemorySecretsResolver();
  await storage.mkdir(DATA);
  service = new ConfigService({
    config: new ConfigRepository({ dataDir: DATA, storage, secrets }),
    secrets,
  });
});

const writeBase = async (extra: string[] = []) => {
  await storage.write(
    join(DATA, 'config.yaml'),
    [
      'provider: anthropic',
      'model: m',
      'apiKey: sk-keep-this1',
      'personality: researcher',
      ...extra,
    ].join('\n'),
  );
};

/** `loadConfigStrict` resolves `~/.ethos` through ETHOS_STATE_DIR; point it at the in-memory dir. */
const loadFromDataDir = async (withSecrets = true) => {
  const prev = process.env.ETHOS_STATE_DIR;
  process.env.ETHOS_STATE_DIR = DATA;
  try {
    return await loadConfigStrict(storage, withSecrets ? secrets : undefined);
  } finally {
    if (prev === undefined) delete process.env.ETHOS_STATE_DIR;
    else process.env.ETHOS_STATE_DIR = prev;
  }
};

describe('ConfigService — desktop.*', () => {
  const IMAGE = `ethos/desktop@sha256:${'a'.repeat(64)}`;

  it('get reports the documented defaults with image unset', async () => {
    await writeBase();
    const r = await service.get();
    expect(r.desktop).toEqual({
      enabled: false,
      native: 'off',
      image: null,
      variant: 'base',
      resolution: { width: 1280, height: 800 },
      network: 'none',
      limits: { memoryMb: 2048, cpus: 2, shmMb: 512, pids: 512 },
      idleTimeoutMin: 20,
      maxStepsPerRun: 80,
      maxRunMinutes: 30,
      settle: { pollMs: 100, maxMs: 2000 },
      context: { keepScreenshots: 3, ceiling: 6 },
      takeover: { waitMs: 600_000 },
      recording: { frames: true, video: false, retainDays: 14 },
    });
  });

  it('writes every key under its dotted name and the loader accepts the file', async () => {
    await writeBase();
    await service.update({
      desktop: {
        enabled: true,
        native: 'auto',
        image: IMAGE,
        variant: 'office',
        resolution: { width: 1024, height: 768 },
        network: 'proxy',
        limits: { memoryMb: 4096, cpus: 1.5, shmMb: 256, pids: 256 },
        idleTimeoutMin: 10,
        maxStepsPerRun: 40,
        maxRunMinutes: 15,
        settle: { pollMs: 50, maxMs: 1500 },
        context: { keepScreenshots: 2, ceiling: 5 },
        takeover: { waitMs: 300_000 },
        recording: { frames: false, video: false, retainDays: 7 },
      },
    });
    const written = await storage.read(join(DATA, 'config.yaml'));
    for (const line of [
      'desktop.enabled: true',
      'desktop.native: auto',
      'desktop.variant: office',
      'desktop.resolution.width: 1024',
      'desktop.resolution.height: 768',
      'desktop.network: proxy',
      'desktop.limits.memoryMb: 4096',
      'desktop.limits.cpus: 1.5',
      'desktop.limits.shmMb: 256',
      'desktop.limits.pids: 256',
      'desktop.idleTimeoutMin: 10',
      'desktop.maxStepsPerRun: 40',
      'desktop.maxRunMinutes: 15',
      'desktop.settle.pollMs: 50',
      'desktop.settle.maxMs: 1500',
      'desktop.context.keepScreenshots: 2',
      'desktop.context.ceiling: 5',
      'desktop.takeover.waitMs: 300000',
      'desktop.recording.frames: false',
      'desktop.recording.video: false',
      'desktop.recording.retainDays: 7',
    ]) {
      expect(written).toContain(line);
    }
    expect(written).toContain(`desktop.image: "${IMAGE}"`);
    const loaded = await loadFromDataDir(false);
    expect(loaded?.parseErrors).toEqual([]);
    expect(loaded?.config.desktop?.resolution).toEqual({ width: 1024, height: 768 });
    const r = await service.get();
    expect(r.desktop.image).toBe(IMAGE);
    expect(r.desktop.limits.cpus).toBe(1.5);
  });

  it('null clears a key so its default applies again', async () => {
    await writeBase(['desktop.maxStepsPerRun: 40']);
    await service.update({ desktop: { maxStepsPerRun: null } });
    const written = await storage.read(join(DATA, 'config.yaml'));
    expect(written).not.toContain('desktop.maxStepsPerRun');
    expect((await service.get()).desktop.maxStepsPerRun).toBe(80);
  });

  it.each([
    ['resolution.width', { resolution: { width: 639 } }],
    ['resolution.height', { resolution: { height: 1081 } }],
    ['limits.cpus', { limits: { cpus: 0 } }],
    ['limits.pids', { limits: { pids: 31 } }],
    ['settle.maxMs', { settle: { maxMs: 99 } }],
    ['takeover.waitMs', { takeover: { waitMs: 999 } }],
    ['recording.retainDays', { recording: { retainDays: 0 } }],
    ['image without a digest pin', { image: 'ethos/desktop:latest' }],
    ['network', { network: 'host' as never }],
  ] satisfies Array<[string, NonNullable<ConfigUpdateInput['desktop']>]>)(
    'refuses an invalid desktop.%s before writing',
    async (_label, desktop) => {
      await writeBase();
      await expect(service.update({ desktop })).rejects.toMatchObject({ code: 'CONFIG_INVALID' });
      expect(await storage.read(join(DATA, 'config.yaml'))).not.toContain('desktop.');
    },
  );

  it('refuses enabling without an image, and clearing the image while enabled', async () => {
    await writeBase();
    await expect(service.update({ desktop: { enabled: true } })).rejects.toMatchObject({
      code: 'CONFIG_INVALID',
    });
    await service.update({ desktop: { enabled: true, image: IMAGE } });
    await expect(service.update({ desktop: { image: null } })).rejects.toMatchObject({
      code: 'CONFIG_INVALID',
    });
    expect(await storage.read(join(DATA, 'config.yaml'))).toContain(`desktop.image: "${IMAGE}"`);
  });

  it('refuses a key that breaks a cross-key rule against a stored sibling', async () => {
    await writeBase(['desktop.context.ceiling: 6', 'desktop.settle.maxMs: 500']);
    await expect(
      service.update({ desktop: { context: { keepScreenshots: 6 } } }),
    ).rejects.toMatchObject({ code: 'CONFIG_INVALID' });
    await expect(service.update({ desktop: { settle: { pollMs: 600 } } })).rejects.toMatchObject({
      code: 'CONFIG_INVALID',
    });
  });
});
