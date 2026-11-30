import { join } from 'node:path';
import { SANDBOX_PROVIDER_FIELDS } from '@ethosagent/config';
import { InMemorySecretsResolver, InMemoryStorage } from '@ethosagent/storage-fs';
import { beforeEach, describe, expect, it } from 'vitest';
import { ConfigRepository } from '../../repositories/config.repository';
import { ConfigService } from '../../services/config.service';

// Plan 08 Wave 2: the Modal, Daytona, Vercel, AgentCore and Fly Machines keys through
// config.get / config.update (every credential write-only with a preview, the generic kinds
// checked on write), and Fly Machines refused as the ACTIVE provider until it is offered
// (`sandboxProviderOfferError`, packages/wiring/src/sandbox-builtins.ts).

const DATA = '/data';
const ref = (path: string) => ['${', 'secrets:', path, '}'].join('');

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
  await storage.write(
    join(DATA, 'config.yaml'),
    ['provider: anthropic', 'model: m', 'apiKey: sk-keep-this1', 'personality: researcher'].join(
      '\n',
    ),
  );
});
const file = async () => (await storage.read(join(DATA, 'config.yaml'))) ?? '';

describe('ConfigService — Wave 2 provider keys', () => {
  it('get has a block for every provider in the table', async () => {
    const s = (await service.get()).executionSandbox;
    for (const name of Object.keys(SANDBOX_PROVIDER_FIELDS)) {
      expect(s.providers, name).toHaveProperty(name);
      expect(s.providerPreviews, name).toHaveProperty(name);
    }
  });

  it('vaults every Wave 2 credential at its ref and returns only previews', async () => {
    const raw = {
      modal: { tokenId: 'ak-modal-raw-0001', tokenSecret: 'as-modal-raw-0002' },
      daytona: { apiKey: 'dtn-raw-key-0003' },
      vercel: { token: 'vercel-raw-token-0004' },
      agentcore: {
        accessKeyId: 'AKIARAWKEY000005',
        secretAccessKey: 'raw-secret-access-0006',
        sessionToken: 'raw-session-token-0007',
      },
      'fly-machines': { apiToken: 'fm2-raw-token-0008' },
    };
    await service.update({ executionSandbox: { providers: raw } });
    const written = await file();
    const read = await service.get();
    for (const [name, fields] of Object.entries(raw)) {
      for (const [field, value] of Object.entries(fields)) {
        const snake = field.replace(/[A-Z]/g, (c) => `_${c.toLowerCase()}`);
        const vault = `execution/${name}/${snake}`;
        expect(written).toContain(`execution.sandbox.providers.${name}.${field}: "${ref(vault)}"`);
        expect(written).not.toContain(value);
        expect(await secrets.get(vault)).toBe(value);
        expect(read.executionSandbox.providerPreviews[name]?.[field]).toBeTruthy();
      }
    }
    expect(JSON.stringify(read)).not.toMatch(/raw-|RAWKEY/);
  });

  it('writes and reads the plain fields of every kind', async () => {
    await service.update({
      executionSandbox: {
        providers: {
          modal: {
            app: 'my-app',
            gpu: 'A100:2',
            snapshotTtlHours: '48',
            snapshotOnExecEnd: 'false',
          },
          daytona: { target: 'eu', hibernate: 'memory' },
          vercel: { teamId: 'team_x', projectId: 'prj_y', plan: 'pro' },
          agentcore: { region: 'us-west-2', networkMode: 'PUBLIC', acceptUnfilteredEgress: 'true' },
          'fly-machines': { app: 'boxes', volumeSizeGb: '10', acceptUnfilteredEgress: 'false' },
        },
      },
    });
    const p = (await service.get()).executionSandbox.providers;
    expect(p.modal).toMatchObject({
      app: 'my-app',
      gpu: 'A100:2',
      snapshotTtlHours: '48',
      snapshotOnExecEnd: 'false',
    });
    expect(p.daytona).toMatchObject({ target: 'eu', hibernate: 'memory' });
    expect(p.vercel).toMatchObject({ teamId: 'team_x', projectId: 'prj_y', plan: 'pro' });
    expect(p.agentcore).toMatchObject({ networkMode: 'PUBLIC', acceptUnfilteredEgress: 'true' });
    expect(p['fly-machines']).toMatchObject({
      volumeSizeGb: '10',
      acceptUnfilteredEgress: 'false',
    });
  });

  it.each([
    [{ daytona: { target: 'ap' } }, /providers\.daytona\.target/],
    [{ 'fly-machines': { volumeSizeGb: '501' } }, /volumeSizeGb/],
    [{ agentcore: { acceptUnfilteredEgress: 'yes' } }, /true or false/],
    [{ agentcore: { workspaceMount: 'efs|x|y|/data' } }, /workspaceMount/],
    [{ modal: { gpu: 'A100:0' } }, /GPU spec/],
    [{ modal: { snapshotOnExecEnd: 'banana' } }, /true or false/],
  ])('refuses %j before any write', async (providers, why) => {
    const before = await file();
    await expect(service.update({ executionSandbox: { providers } })).rejects.toThrow(why);
    expect(await file()).toBe(before);
  });
});

describe('ConfigService — a provider that is not offered', () => {
  it('refuses fly-machines as execution.sandbox.provider', async () => {
    await expect(
      service.update({ executionSandbox: { provider: 'fly-machines' } }),
    ).rejects.toThrow(/not offered yet/);
    expect(await file()).not.toContain('execution.sandbox.provider:');
  });

  it('refuses fly-machines as a per-personality override', async () => {
    await expect(
      service.update({ executionSandbox: { for: { researcher: 'fly-machines' } } }),
    ).rejects.toThrow(/not offered yet/);
  });

  it('still saves its keys', async () => {
    await service.update({ executionSandbox: { providers: { 'fly-machines': { app: 'boxes' } } } });
    expect(await file()).toContain('execution.sandbox.providers.fly-machines.app: boxes');
  });

  it('every other built-in can be the active provider', async () => {
    for (const name of ['e2b', 'modal', 'daytona', 'vercel', 'agentcore']) {
      await service.update({ executionSandbox: { provider: name } });
      expect(await file()).toContain(`execution.sandbox.provider: ${name}`);
    }
  });
});
