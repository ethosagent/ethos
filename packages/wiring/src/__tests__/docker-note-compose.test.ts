// Plan actionable-failures §4.5 / L1.6 at the compose level: the real `createExecutionRouting` over a
// real `DockerExecutionBackend` (availability injected, no daemon) feeds the real injectors. The
// note must name the mounts the container actually gets (`mountsFor`), and the injected prompt
// text must be byte-identical across two turns (the static prefix,
// packages/core/src/__tests__/prompt-prefix-stability.test.ts).
import { DefaultExecutionBackendRegistry } from '@ethosagent/core';
import { DockerExecutionBackend } from '@ethosagent/execution-docker';
import { noopLogger } from '@ethosagent/logger';
import type { PersonalityConfig } from '@ethosagent/types';
import { describe, expect, it } from 'vitest';
import { createExecutionRouting } from '../compose-tools';
import { dockerNoteInjector } from '../docker-prompt-note';
import { toolFailureGuidanceInjector } from '../tool-failure-guidance';

const ETHOS_HOME = '/state-home/.ethos';
const CWD = '/work/project';
const IMAGE = `node@sha256:${'0'.repeat(64)}`;
const secrets = {
  get: async () => null,
  set: async () => {},
  delete: async () => {},
  list: async () => [],
};

async function setup(opts: { disableDocker?: boolean } = {}) {
  const registry = new DefaultExecutionBackendRegistry();
  registry.register(
    'docker',
    (ctx) =>
      new DockerExecutionBackend(
        ctx,
        async () => true,
        async () => null,
      ),
  );
  const people = [
    { id: 'coder', name: 'coder', toolset: ['terminal'] },
    { id: 'chat', name: 'chat', toolset: [] },
  ] as never as PersonalityConfig[];
  const routing = await createExecutionRouting({
    personalities: { get: (id: string) => people.find((p) => p.id === id) as never },
    activePerson: people[1] as never,
    registry,
    secrets,
    logger: noopLogger,
    substitutionVars: { ethosHome: ETHOS_HOME, cwd: CWD },
    disableDocker: opts.disableDocker === true,
    docker: { image: IMAGE },
    containerized: { env: {}, fileExists: () => false, readFile: () => null },
  });
  return routing;
}

describe('docker note over real routing and a real DockerExecutionBackend', () => {
  it('names the cwd and the personality own dir the container really mounts', async () => {
    const routing = await setup();
    const note = await dockerNoteInjector(routing).inject({ personalityId: 'coder' } as never);
    const text = note?.content ?? '';
    expect(text).not.toContain('No host path is visible');
    expect(text).toContain(`${CWD} (`);
    expect(text).toContain(`${ETHOS_HOME}/personalities/coder`);
  });

  it('is absent for a personality with no exec tool', async () => {
    const routing = await setup();
    expect(await dockerNoteInjector(routing).inject({ personalityId: 'chat' } as never)).toBeNull();
  });

  it('the composed injector output is byte-identical across two turns', async () => {
    const routing = await setup();
    const injectors = [dockerNoteInjector(routing), toolFailureGuidanceInjector()];
    const turn = async () => {
      const parts: string[] = [];
      for (const inj of injectors) {
        parts.push((await inj.inject({ personalityId: 'coder' } as never))?.content ?? '');
      }
      return parts.join('\n\n');
    };
    const first = await turn();
    const second = await turn();
    expect(first).toContain('## Docker sandbox execution');
    expect(first).toContain('## When a tool fails');
    expect(second).toBe(first);
  });
});
