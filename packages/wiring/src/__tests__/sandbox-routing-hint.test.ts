// A real user ran a goal as `engineer` with `execution.sandbox.provider: fake` and no
// `execution.docker.image`: engineer is not routed to the sandbox (a default provider routes only
// `execution: remote` personalities under `execution.remote: sandbox`, by design), so its exec
// tools refused with the Docker image sentence and nothing said the sandbox was one key away.
// The hint names that key, on every surface, without changing where anything runs.
import { DefaultExecutionBackendRegistry } from '@ethosagent/core';
import { DOCKER_IMAGE_MISSING_MESSAGE } from '@ethosagent/execution-docker';
import { DefaultSandboxProviderRegistry } from '@ethosagent/execution-sandbox';
import {
  createFakeSandboxProvider,
  createMemoryLedger,
} from '@ethosagent/execution-sandbox/testing';
import { noopLogger } from '@ethosagent/logger';
import { InMemoryStorage } from '@ethosagent/storage-fs';
import type { ExecutionBackend, PersonalityConfig } from '@ethosagent/types';
import { describe, expect, it } from 'vitest';
import { composeSandbox } from '../compose-sandbox';
import { createExecutionRouting } from '../compose-tools';
import {
  buildExecutionPosture,
  LOCAL_FALLBACK_REFUSAL,
  type SandboxRoutingConfig,
  sandboxNotRoutedHint,
} from '../resolve-execution-posture';

const HINT =
  "A cloud sandbox provider is configured (execution.sandbox.provider: fake) but personality 'engineer' is not routed to it; set execution.sandbox.for.engineer: fake (Personalities → engineer → Execution → Cloud sandbox provider, or Settings → Execution → Sandbox) and restart.";

const NOT_CONTAINERIZED = { env: {}, fileExists: () => false, readFile: () => null };
const IMAGE = `node@sha256:${'c'.repeat(64)}`;
const engineer = { id: 'engineer', name: 'engineer', toolset: ['terminal'] } as PersonalityConfig;
const cfg = (over: Partial<SandboxRoutingConfig> = {}): SandboxRoutingConfig => ({
  remote: 'ssh',
  for: {},
  ...over,
});

describe('sandboxNotRoutedHint', () => {
  it('names the key for an exec personality the default provider does not route', () => {
    expect(sandboxNotRoutedHint(engineer, cfg({ provider: 'fake' }))).toBe(HINT);
  });

  it('names another pin when no default provider is set', () => {
    expect(sandboxNotRoutedHint(engineer, cfg({ for: { researcher: 'e2b' } }))).toBe(
      HINT.replace(
        'execution.sandbox.provider: fake',
        'execution.sandbox.for.researcher: e2b',
      ).replace('for.engineer: fake', 'for.engineer: e2b'),
    );
  });

  it.each([
    ['no sandbox configured', engineer, cfg()],
    ['no sandbox input at all', engineer, undefined],
    ['pinned with for.<id>', engineer, cfg({ provider: 'fake', for: { engineer: 'fake' } })],
    [
      'execution: remote under execution.remote: sandbox',
      { ...engineer, execution: 'remote' } as PersonalityConfig,
      cfg({ remote: 'sandbox', provider: 'fake' }),
    ],
    [
      'execution: none',
      { ...engineer, execution: 'none' } as PersonalityConfig,
      cfg({ provider: 'fake' }),
    ],
    [
      'no exec tool',
      { ...engineer, toolset: ['read_file'] } as PersonalityConfig,
      cfg({ provider: 'fake' }),
    ],
  ])('is absent: %s', (_, person, sandbox) => {
    expect(sandboxNotRoutedHint(person, sandbox)).toBeUndefined();
  });
});

describe('buildExecutionPosture → sandboxNotRouted (character sheet, doctor, web)', () => {
  const build = (sandbox: SandboxRoutingConfig | undefined, dockerImage?: string) =>
    buildExecutionPosture({
      personality: engineer,
      containerized: NOT_CONTAINERIZED,
      sshConfigured: false,
      dockerImage,
      ...(sandbox ? { sandbox } : {}),
    });

  it('docker without an image + provider set + engineer not routed → the hint', async () => {
    const posture = await build(cfg({ provider: 'fake' }));
    expect(posture.backend).toBe('docker');
    expect(posture.dockerImageMissing).toBeDefined();
    expect(posture.sandboxNotRouted).toEqual({ message: HINT });
  });

  it('absent when the posture can run (an image is configured)', async () => {
    expect((await build(cfg({ provider: 'fake' }), IMAGE)).sandboxNotRouted).toBeUndefined();
  });

  it('absent when no sandbox is configured, or the personality is pinned', async () => {
    expect((await build(undefined)).sandboxNotRouted).toBeUndefined();
    expect((await build(cfg())).sandboxNotRouted).toBeUndefined();
    const pinned = cfg({ provider: 'fake', for: { engineer: 'fake' } });
    expect((await build(pinned)).sandboxNotRouted).toBeUndefined();
  });
});

describe('the exec route the agent sees (createExecutionRouting)', () => {
  const SECRETS = {
    get: async () => null,
    set: async () => {},
    delete: async () => {},
    list: async () => [],
  };
  const dockerStub = {
    name: 'docker',
    isAvailable: () => Promise.resolve(true),
    exec: () => {
      throw new Error('not used');
    },
    spawnSession: () => {
      throw new Error('not used');
    },
    mountsFor: () => [],
    dispose: () => Promise.resolve(),
  } as ExecutionBackend;

  async function route(opts: {
    sandbox?: Record<string, unknown>;
    image?: string;
    disableDocker?: boolean;
  }) {
    const registry = new DefaultExecutionBackendRegistry();
    registry.register('docker', () => dockerStub);
    const providers = new DefaultSandboxProviderRegistry();
    providers.register('fake', () => createFakeSandboxProvider({ mode: 'filesystem' }));
    const rt = opts.sandbox
      ? composeSandbox({
          sandbox: opts.sandbox,
          registry: providers,
          dataDir: '/state',
          storage: new InMemoryStorage(),
          secrets: SECRETS,
          logger: noopLogger,
          ledger: createMemoryLedger(),
          startReapers: false,
        })
      : undefined;
    const routing = await createExecutionRouting({
      personalities: { get: (id: string) => (id === engineer.id ? engineer : undefined) },
      activePerson: engineer,
      registry,
      ...(rt ? { sandbox: rt } : {}),
      secrets: SECRETS,
      logger: noopLogger,
      substitutionVars: { ethosHome: '/state', cwd: '/work' },
      disableDocker: opts.disableDocker ?? false,
      containerized: NOT_CONTAINERIZED,
      ...(opts.image ? { docker: { image: opts.image } } : {}),
    });
    const r = await routing.exec('engineer');
    await routing.dispose();
    return r;
  }

  it('the reported scenario: provider fake, engineer not routed, docker without an image', async () => {
    const r = await route({ sandbox: { provider: 'fake' } });
    expect(r.backend).toBeUndefined();
    expect(r.hostExecForbidden).toBe(true);
    expect(r.hostExecForbiddenMessage).toBe(`${DOCKER_IMAGE_MISSING_MESSAGE} ${HINT}`);
  });

  it('docker disabled without the local opt-in: the existing refusal plus the hint', async () => {
    const r = await route({ sandbox: { provider: 'fake' }, disableDocker: true });
    expect(r.hostExecForbidden).toBe(true);
    expect(r.hostExecForbiddenMessage).toBe(`${LOCAL_FALLBACK_REFUSAL} ${HINT}`);
  });

  it('routed with for.engineer: the sandbox runs it, no hint', async () => {
    const r = await route({ sandbox: { provider: 'fake', for: { engineer: 'fake' } } });
    expect(r.backend).toBeDefined();
    expect(r.backend?.name).not.toBe('docker');
    expect(r.hostExecForbiddenMessage ?? '').not.toContain('not routed');
  });

  it('no sandbox configured: the docker route is unchanged (the backend refuses by name)', async () => {
    const r = await route({});
    expect(r.backend).toBeDefined();
    expect(r.hostExecForbidden).toBe(false);
    expect(r.hostExecForbiddenMessage).toBeUndefined();
  });

  it('provider set but an image configured: unchanged, it can run', async () => {
    const r = await route({ sandbox: { provider: 'fake' }, image: IMAGE });
    expect(r.backend).toBeDefined();
    expect(r.hostExecForbidden).toBe(false);
  });
});
