import { join } from 'node:path';
import { InMemorySecretsResolver, InMemoryStorage } from '@ethosagent/storage-fs';
import { beforeEach, describe, expect, it } from 'vitest';
import { ConfigRepository } from '../../repositories/config.repository';
import { ConfigService } from '../../services/config.service';

const DATA = '/ethos';

// Saving the Triggers form must not turn a mission hook into one `buildWebhooks` drops
// (`mode` and the other turn keys are refused beside `mission`).
describe('ConfigService — mission webhooks', () => {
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
      [
        'provider: anthropic',
        'model: m',
        'apiKey: sk-keep-this1',
        'personality: researcher',
        'webhooks.gh.personalityId: researcher',
        'webhooks.gh.secret: s3cret-bearer',
        'webhooks.gh.mission: m1',
        'webhooks.gh.hmac.secret: signing-secret',
      ].join('\n'),
    );
  });

  it('a mission hook is read back with its mission and survives a save without gaining turn keys', async () => {
    expect((await service.get()).webhooks.gh?.mission).toBe('m1');

    // What the Triggers form sends for a mission hook, and what an old client would send (`mode`).
    await service.update({ webhooks: { gh: { personalityId: 'researcher', mode: 'sync' } } });
    const written = await storage.read(join(DATA, 'config.yaml'));
    expect(written).toContain('webhooks.gh.mission: m1');
    expect(written).toContain('webhooks.gh.hmac.secret:');
    expect(written).not.toContain('webhooks.gh.mode');
    expect((await service.get()).webhooks.gh?.mission).toBe('m1');
  });
});
