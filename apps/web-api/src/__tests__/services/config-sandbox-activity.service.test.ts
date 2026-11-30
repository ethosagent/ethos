import { join } from 'node:path';
import { InMemorySecretsResolver, InMemoryStorage } from '@ethosagent/storage-fs';
import { beforeEach, describe, expect, it } from 'vitest';
import { ConfigRepository } from '../../repositories/config.repository';
import { ConfigService } from '../../services/config.service';

// Plan 08-sandbox-providers Task 1.5.1: `execution.sandbox.activity.bufferLines` through
// config.get and config.update (bounds refused on write, clamped on a hand-edited read).

const DATA = '/data';
let storage: InMemoryStorage;
let service: ConfigService;

beforeEach(async () => {
  storage = new InMemoryStorage();
  const secrets = new InMemorySecretsResolver();
  await storage.mkdir(DATA);
  service = new ConfigService({
    config: new ConfigRepository({ dataDir: DATA, storage, secrets }),
    secrets,
  });
  await storage.write(
    join(DATA, 'config.yaml'),
    ['provider: anthropic', 'model: m', 'apiKey: sk-keep-this1', 'personality: researcher'].join(
      '\n',
    ),
  );
});
const file = async () => (await storage.read(join(DATA, 'config.yaml'))) ?? '';
const activity = async () => (await service.get()).executionSandbox.activity;

describe('ConfigService - execution.sandbox.activity.bufferLines', () => {
  it('get reports the default 500', async () => {
    expect(await activity()).toEqual({ bufferLines: 500 });
  });

  it('round-trips a value; null removes the line and restores the default', async () => {
    await service.update({ executionSandbox: { activity: { bufferLines: 1200 } } });
    expect(await file()).toContain('execution.sandbox.activity.bufferLines: 1200');
    expect(await activity()).toEqual({ bufferLines: 1200 });
    await service.update({ executionSandbox: { activity: { bufferLines: null } } });
    expect(await file()).not.toContain('activity.bufferLines');
    expect(await activity()).toEqual({ bufferLines: 500 });
  });

  it('reads a hand-edited out-of-range value clamped, as the runtime uses it', async () => {
    await storage.write(
      join(DATA, 'config.yaml'),
      [
        'provider: anthropic',
        'model: m',
        'apiKey: sk-keep-this1',
        'personality: researcher',
        'execution.sandbox.activity.bufferLines: 10',
      ].join('\n'),
    );
    expect(await activity()).toEqual({ bufferLines: 50 });
  });

  it.each([49, 5001, 100.5])('refuses %s before writing, naming the key', async (n) => {
    await expect(
      service.update({ executionSandbox: { activity: { bufferLines: n } } }),
    ).rejects.toMatchObject({
      code: 'CONFIG_INVALID',
      message: expect.stringContaining('execution.sandbox.activity.bufferLines'),
    });
    expect(await file()).not.toContain('execution.sandbox');
  });
});
