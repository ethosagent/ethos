// Plan 08 FIX A and FIX B through config.get / config.update and the web-contracts schema: both
// trust lists take canonical plugin ids only; the RPC schema, the web-api validator and the
// config.yaml parser refuse a raw id with the same words (`pluginIdError`, packages/types).

import { join } from 'node:path';
import { configParseNotices, parseConfigYaml } from '@ethosagent/config';
import { InMemorySecretsResolver, InMemoryStorage } from '@ethosagent/storage-fs';
import { pluginIdError } from '@ethosagent/types';
import { contract } from '@ethosagent/web-contracts';
import { beforeEach, describe, expect, it } from 'vitest';
import { ConfigRepository } from '../../repositories/config.repository';
import { ConfigService } from '../../services/config.service';

const DATA = '/data';
const HINT =
  "must be a plugin id like 'acme' (lowercase, digits, '-'); its canonical form is 'acme-io-co'";

let storage: InMemoryStorage;
let service: ConfigService;

beforeEach(async () => {
  storage = new InMemoryStorage();
  const secrets = new InMemorySecretsResolver();
  await storage.mkdir(DATA);
  await storage.write(
    join(DATA, 'config.yaml'),
    ['provider: anthropic', 'model: m', 'personality: p'].join('\n'),
  );
  service = new ConfigService({
    config: new ConfigRepository({ dataDir: DATA, storage, secrets }),
    secrets,
  });
});

const file = async () => (await storage.read(join(DATA, 'config.yaml'))) ?? '';

describe('execution.trustedExecutionPlugins (FIX B)', () => {
  it('get reports none on a fresh install, update writes the list, null clears it', async () => {
    expect((await service.get()).executionTrust).toEqual({ trustedExecutionPlugins: [] });
    await service.update({ executionTrust: { trustedExecutionPlugins: ['acme-io-co', 'beta'] } });
    expect(await file()).toContain('execution.trustedExecutionPlugins: acme-io-co,beta');
    expect(parseConfigYaml(await file()).execution?.trustedExecutionPlugins).toEqual([
      'acme-io-co',
      'beta',
    ]);
    expect((await service.get()).executionTrust).toEqual({
      trustedExecutionPlugins: ['acme-io-co', 'beta'],
    });
    await service.update({ executionTrust: { trustedExecutionPlugins: null } });
    expect(await file()).not.toContain('trustedExecutionPlugins');
  });

  it('refuses a non-canonical id, naming the canonical form', async () => {
    await expect(
      service.update({ executionTrust: { trustedExecutionPlugins: ['Acme.IO_co'] } }),
    ).rejects.toThrow(`execution.trustedExecutionPlugins entry 'Acme.IO_co' ${HINT}`);
  });
});

describe('config / web-contracts parity for plugin ids (FIX A)', () => {
  const issues = (patch: unknown) => {
    const r = contract.config.update['~orpc'].inputSchema?.['~standard'].validate(patch);
    if (!r || r instanceof Promise) throw new Error('expected a synchronous schema');
    return (r.issues ?? []).map((i) => i.message);
  };

  it('the RPC schema refuses what config refuses, with the same message', () => {
    expect(pluginIdError('Acme.IO_co')).toBe(HINT);
    expect(issues({ executionSandbox: { trustedPlugins: ['Acme.IO_co'] } })).toEqual([HINT]);
    expect(issues({ executionTrust: { trustedExecutionPlugins: ['Acme.IO_co'] } })).toEqual([HINT]);
    expect(issues({ executionSandbox: { trustedPlugins: ['acme-io-co'] } })).toEqual([]);
    const { warnings } = configParseNotices(
      parseConfigYaml('execution.sandbox.trustedPlugins: Acme.IO_co'),
    );
    expect(warnings.join('\n')).toContain(HINT);
  });

  it('the RPC schema refuses a provider name with a non-canonical plugin id', () => {
    expect(issues({ executionSandbox: { provider: 'acme.io/cloud' } })).not.toEqual([]);
    expect(issues({ executionSandbox: { provider: 'acme-io/cloud' } })).toEqual([]);
  });
});
