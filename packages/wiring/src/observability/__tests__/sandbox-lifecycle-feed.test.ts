// Plan 08 Task 1.5.1 — every lifecycle kind the activity feed records reaches
// `sandbox.lifecycle` through `composeSandbox({ onEvent })`, metadata only:
// no clear workspace key, no env value, no command.
import { DefaultSandboxProviderRegistry } from '@ethosagent/execution-sandbox';
import {
  collectExec,
  createFakeSandboxProvider,
  createMemoryLedger,
} from '@ethosagent/execution-sandbox/testing';
import { noopLogger } from '@ethosagent/logger';
import { detectSecrets } from '@ethosagent/safety-redact';
import { InMemoryStorage } from '@ethosagent/storage-fs';
import type { SecretsResolver } from '@ethosagent/types';
import { describe, expect, it } from 'vitest';
import { composeSandbox } from '../../compose-sandbox';
import { sandboxLifecycleInput, sandboxLifecyclePayload } from '../sandbox-lifecycle-event';

const TOKEN = 'ghp_lifecycle_env_value_987654';
const SECRETS: SecretsResolver = {
  get: async (ref) => (ref === 'vault/t' ? TOKEN : null),
  set: async () => {},
  delete: async () => {},
  list: async () => [],
};

describe('sandbox.lifecycle from the activity feed', () => {
  it('created, hibernated, restored, destroyed and lost yield five metadata-only payloads', async () => {
    const registry = new DefaultSandboxProviderRegistry();
    registry.register('fake', () => createFakeSandboxProvider({ mode: 'filesystem' }));
    const payloads: Record<string, unknown>[] = [];
    const rt = composeSandbox({
      sandbox: { provider: 'fake', env: { GITHUB_TOKEN: ['${', 'secrets:vault/t', '}'].join('') } },
      registry,
      dataDir: '/state',
      storage: new InMemoryStorage(),
      secrets: SECRETS,
      logger: noopLogger,
      ledger: createMemoryLedger(),
      startReapers: false,
      onEvent: (key, entry) =>
        payloads.push(sandboxLifecyclePayload(sandboxLifecycleInput(key, entry))),
    });
    const key = 'goal:0f3c2a9e-1111-4222-8333-444455556666';
    const backend = await rt.backendFor('fake');
    await collectExec(backend.exec('echo $GITHUB_TOKEN', { workspaceKey: key }));
    const m = await rt.managerFor('fake');
    await m.hibernate(key, 'idle');
    await m.ensureRunning(key);
    await m.destroy(key, 'cli');
    await collectExec(backend.exec('true', { workspaceKey: 'session:s' }));
    m.markLost('session:s', 'gone');
    expect(payloads.map((p) => p.kind)).toEqual([
      'created',
      'hibernated',
      'restored',
      'destroyed',
      'created',
      'lost',
    ]);
    const text = JSON.stringify(payloads);
    expect(text).not.toContain(key);
    expect(text).not.toContain(TOKEN);
    expect(text).not.toContain('echo');
    expect(detectSecrets(text)).toEqual([]);
    expect(rt.activity.tail(key, 10).map((e) => e.kind)).toContain('exec-start');
    await rt.dispose();
  });
});
