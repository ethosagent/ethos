import { join } from 'node:path';
import { InMemoryStorage } from '@ethosagent/storage-fs';
import { describe, expect, it } from 'vitest';
import { ethosDir, loadConfigStrict, readRawConfig } from '../index';
import { serializeConfigLines } from '../serialize';

const base = ['provider: anthropic', 'model: m', 'apiKey: sk', 'personality: researcher'];
const hook = ['webhooks.gh.personalityId: researcher', 'webhooks.gh.secret: s3cret'];
const signed = ['webhooks.gh.hmac.secret: signing'];

async function put(yaml: string) {
  const storage = new InMemoryStorage();
  await storage.mkdir(ethosDir());
  await storage.write(join(ethosDir(), 'config.yaml'), yaml);
  return storage;
}

describe('webhooks.<hookId>.mission', () => {
  it('parses the mission id and writes it back', async () => {
    const cfg = await readRawConfig(
      await put([...base, ...hook, ...signed, 'webhooks.gh.mission: m1'].join('\n')),
    );
    expect(cfg?.webhooks?.gh?.mission).toBe('m1');
    if (!cfg) throw new Error('no config');
    expect(serializeConfigLines(cfg)).toContain('webhooks.gh.mission: m1');
  });

  it('leaves an ordinary hook without the key', async () => {
    const cfg = await readRawConfig(await put([...base, ...hook].join('\n')));
    expect(cfg?.webhooks?.gh).not.toHaveProperty('mission');
  });

  it('refuses the settings that start or shape a turn, because a mission hook runs none', async () => {
    for (const extra of [
      'webhooks.gh.prefilter: x.sh',
      'webhooks.gh.mode: ack',
      'webhooks.gh.deliverOnly: true',
      'webhooks.gh.private: true',
      'webhooks.gh.sessionKey: k',
      'webhooks.gh.deliver.0.type: log',
    ]) {
      const r = await loadConfigStrict(
        await put([...base, ...hook, ...signed, 'webhooks.gh.mission: m1', extra].join('\n')),
      );
      expect(r?.parseErrors.join('\n'), extra).toMatch(/mission/);
      expect(r?.config.webhooks).toBeUndefined();
    }
  });

  it('refuses a mission hook without hmac.secret, because the signature is its only replay and forgery gate', async () => {
    const r = await loadConfigStrict(
      await put([...base, ...hook, 'webhooks.gh.mission: m1'].join('\n')),
    );
    expect(r?.parseErrors.join('\n')).toMatch(/webhooks\.gh: mission requires hmac\.secret/);
    expect(r?.config.webhooks).toBeUndefined();
  });

  it('accepts a mission hook that has hmac.secret', async () => {
    const r = await loadConfigStrict(
      await put([...base, ...hook, ...signed, 'webhooks.gh.mission: m1'].join('\n')),
    );
    expect(r?.parseErrors).toEqual([]);
    expect(r?.config.webhooks?.gh?.mission).toBe('m1');
  });

  it('refuses an id that is not a plain mission id', async () => {
    const r = await loadConfigStrict(
      await put([...base, ...hook, ...signed, 'webhooks.gh.mission: ../etc'].join('\n')),
    );
    expect(r?.parseErrors.join('\n')).toMatch(/mission/);
  });
});
