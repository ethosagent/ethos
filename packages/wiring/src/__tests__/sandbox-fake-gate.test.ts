// Plan 08 S5 — the fake provider exists only when the host was booted with
// ETHOS_SANDBOX_FAKE=1; otherwise `execution.sandbox.provider: fake` is
// `provider-unknown`.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { DefaultSandboxProviderRegistry } from '@ethosagent/execution-sandbox';
import { InMemoryStorage } from '@ethosagent/storage-fs';
import { describe, expect, it } from 'vitest';
import { devSandboxProvidersFromEnv, registerBuiltinSandboxProviders } from '../compose-sandbox';
import { resolveExecutionPosture } from '../resolve-execution-posture';

const NOT_CONTAINERIZED = { env: {}, fileExists: () => false, readFile: () => null };
const ENGINEER = { id: 'engineer', name: 'engineer', toolset: ['terminal'] } as never;

function postureWith(devProviders: string[]) {
  const registry = new DefaultSandboxProviderRegistry();
  registerBuiltinSandboxProviders(registry, {
    devProviders,
    storage: new InMemoryStorage(),
    dataDir: '/s',
  });
  return resolveExecutionPosture({
    personality: ENGINEER,
    containerized: NOT_CONTAINERIZED,
    sshConfigured: false,
    sandbox: {
      remote: 'ssh',
      provider: 'fake',
      for: { engineer: 'fake' },
      known: (n) => registry.get(n) !== undefined,
      capabilitiesOf: () => undefined,
      sandboxAvailable: (n) => registry.get(n) !== undefined,
    },
  });
}

describe('sandbox fake gate (S5)', () => {
  it('only ETHOS_SANDBOX_FAKE=1 turns the flag on', () => {
    expect(devSandboxProvidersFromEnv({ ETHOS_SANDBOX_FAKE: '1' })).toEqual(['fake']);
    expect(devSandboxProvidersFromEnv({})).toEqual([]);
    expect(devSandboxProvidersFromEnv({ ETHOS_SANDBOX_FAKE: 'true' })).toEqual([]);
  });

  it('without the flag, provider fake is provider-unknown', () => {
    expect(postureWith([]).sandboxRefused?.reason).toBe('provider-unknown');
  });

  it('with the flag, fake is registered and the posture routes', () => {
    const posture = postureWith(['fake']);
    expect(posture.backend).toBe('sandbox');
    expect(posture.sandboxRefused).toBeUndefined();
  });

  it('the app hosts read the flag through devSandboxProvidersFromEnv', () => {
    const root = join(import.meta.dirname, '..', '..', '..', '..');
    const read = (f: string) => readFileSync(join(root, f), 'utf8');
    expect(read('apps/ethos/src/wiring.ts')).toContain('devSandboxProvidersFromEnv(process.env)');
    // web-api: index.ts hands `process.env` to `sandboxSurfaces`, which passes it on to
    // `sandboxCatalogOptions` (apps/web-api/src/services/sandboxes.service.ts).
    expect(read('apps/web-api/src/index.ts')).toMatch(
      /sandboxSurfaces\([\s\S]{0,200}env: process\.env/,
    );
    expect(read('apps/web-api/src/services/sandboxes.service.ts')).toMatch(
      /sandboxCatalogOptions\(\s*\{ env: opts\.env/,
    );
    expect(read('apps/web-api/src/services/sandbox-providers.service.ts')).toContain(
      'devSandboxProvidersFromEnv(opts.env)',
    );
  });
});
