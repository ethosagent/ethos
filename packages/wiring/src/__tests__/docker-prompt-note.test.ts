// Plan actionable-failures §4.5 / L1.6 (D10): on a docker posture the model is told where its
// commands run. Static per personality (network, mounts come from config), so the cached prefix
// stays byte-identical (packages/core/src/__tests__/prompt-prefix-stability.test.ts).
import { ForbiddenMountError } from '@ethosagent/execution-docker';
import type { ExecutionPosture, MountSpec, PersonalityConfig } from '@ethosagent/types';
import { describe, expect, it } from 'vitest';
import { dockerNoteContent, dockerNoteInjector } from '../docker-prompt-note';

const MOUNTS: MountSpec[] = [
  { hostPath: '/Users/me/work', containerPath: '/work', mode: 'rw' },
  { hostPath: '/Users/me/ref', containerPath: '/ref', mode: 'ro' },
];

function posture(over: Partial<ExecutionPosture>): ExecutionPosture {
  return {
    backend: 'docker',
    networkMode: 'none',
    memoryMb: 512,
    containerized: false,
    mounts: MOUNTS,
    scratchPaths: ['/tmp'],
    ...over,
  } as ExecutionPosture;
}

const PERSON = { id: 'coder', name: 'Coder', toolset: ['terminal'] } as PersonalityConfig;

type Turn = {
  person?: PersonalityConfig;
  backend?: { name: string; mountsFor?: (p: PersonalityConfig) => MountSpec[] };
  posture: ExecutionPosture;
  buildError?: string;
};

const dockerTurn = (mountsFor: (p: PersonalityConfig) => MountSpec[] = () => MOUNTS): Turn => ({
  person: PERSON,
  backend: { name: 'docker', mountsFor },
  posture: posture({ mounts: [] }),
});

/** A routing whose `resolveTurn` is scripted per call (a value, or a function that may throw). */
function routing(...turns: Array<Turn | undefined | (() => Turn | undefined)>) {
  let i = 0;
  return {
    resolveTurn: async () => {
      const t = turns[Math.min(i++, turns.length - 1)];
      return (typeof t === 'function' ? t() : t) as never;
    },
  };
}

describe('dockerNoteContent', () => {
  const text = dockerNoteContent({ networkMode: 'none', mounts: MOUNTS });

  it('names the exec tools, the container, the network and each mount with its mode', () => {
    expect(text).toContain('## Docker sandbox execution');
    for (const tool of ['terminal', 'run_code', 'run_tests', 'lint', 'process_*']) {
      expect(text).toContain(tool);
    }
    expect(text).toContain('Linux container');
    expect(text).toContain('network none');
    expect(text).toContain('/Users/me/work (read-write)');
    expect(text).toContain('/Users/me/ref (read-only)');
  });

  it('says host programs, the Docker CLI and the Docker socket are unreachable by design', () => {
    expect(text).toMatch(/Host programs.*Docker CLI.*Docker socket.*not reachable.*by design/s);
    expect(text).toContain('Never suggest mounting the Docker socket');
    expect(text).toContain('DOCKER_HOST');
  });

  it('says start-up errors carry an [ethos remedy] block', () => {
    expect(text).toContain('[ethos remedy');
  });

  it('with no mounts says no host path is visible; bridge says bridge', () => {
    const t = dockerNoteContent({ networkMode: 'bridge', mounts: [] });
    expect(t).toContain('network bridge');
    expect(t).toContain('No host path is visible');
  });

  it('is byte-identical for the same input', () => {
    expect(dockerNoteContent({ networkMode: 'none', mounts: MOUNTS })).toBe(text);
  });
});

describe('dockerNoteInjector', () => {
  it('lists the mounts the BACKEND derives, not the posture (which carries none), byte-identical across calls', async () => {
    const inj = dockerNoteInjector(routing(dockerTurn()));
    expect(inj.id).toBe('docker-execution');
    expect(inj.priority).toBe(30);
    const a = await inj.inject({ personalityId: 'p' } as never);
    const b = await inj.inject({ personalityId: 'p' } as never);
    expect(a?.content).toContain('/Users/me/work (read-write)');
    expect(a?.content).not.toContain('No host path is visible');
    expect(a?.content).toBe(b?.content);
  });

  it('is null when mountsFor refuses a forbidden mount, and drops any remembered note', async () => {
    let refuse = false;
    const inj = dockerNoteInjector(
      routing(
        dockerTurn(() => {
          if (refuse) throw new ForbiddenMountError('/var/run/docker.sock');
          return MOUNTS;
        }),
      ),
    );
    expect(await inj.inject({ personalityId: 'p' } as never)).not.toBeNull();
    refuse = true;
    expect(await inj.inject({ personalityId: 'p' } as never)).toBeNull();
  });

  it.each([
    ['local', { backend: { name: 'local' }, posture: posture({ backend: 'local', mounts: [] }) }],
    ['ssh', { backend: { name: 'ssh' }, posture: posture({ backend: 'ssh', mounts: [] }) }],
    ['sandbox', { backend: { name: 'sandbox' }, posture: posture({ backend: 'sandbox' }) }],
    ['none', { posture: posture({ backend: 'none', mounts: [] }) }],
    [
      'refused docker (daemon absent)',
      { posture: posture({ dockerAbsent: { reason: 'unavailable' } as never }) },
    ],
    ['docker posture but no backend and no build error', { posture: posture({}) }],
  ] as const)('is null for %s', async (_n, turn) => {
    const inj = dockerNoteInjector(routing(turn as never));
    expect(await inj.inject({ personalityId: 'p' } as never)).toBeNull();
  });

  it('is null with no personality and when the turn does not resolve', async () => {
    expect(
      await dockerNoteInjector(routing(undefined)).inject({ personalityId: 'p' } as never),
    ).toBeNull();
    expect(await dockerNoteInjector(routing(dockerTurn())).inject({} as never)).toBeNull();
  });

  describe('a transient resolution failure does not flip the note off between turns', () => {
    const remembered = async (second: Turn | (() => Turn | undefined)) => {
      const inj = dockerNoteInjector(routing(dockerTurn(), second));
      const first = await inj.inject({ personalityId: 'p' } as never);
      const next = await inj.inject({ personalityId: 'p' } as never);
      return { first, next };
    };

    it('backend build failure (docker posture, buildError, no backend): keeps the last note', async () => {
      const { first, next } = await remembered({ posture: posture({}), buildError: 'boom' });
      expect(first?.content).toBeDefined();
      expect(next?.content).toBe(first?.content);
    });

    it('resolveTurn throwing: keeps the last note', async () => {
      const { first, next } = await remembered(() => {
        throw new Error('transient');
      });
      expect(next?.content).toBe(first?.content);
    });

    it('mountsFor throwing something other than ForbiddenMountError: keeps the last note', async () => {
      const { first, next } = await remembered(
        dockerTurn(() => {
          throw new Error('stat failed');
        }),
      );
      expect(next?.content).toBe(first?.content);
    });

    it('with nothing remembered, a transient failure yields null', async () => {
      const inj = dockerNoteInjector(
        routing(() => {
          throw new Error('transient');
        }),
      );
      expect(await inj.inject({ personalityId: 'p' } as never)).toBeNull();
    });

    it('a definitive non-docker posture clears the memory', async () => {
      const inj = dockerNoteInjector(
        routing(
          dockerTurn(),
          { posture: posture({ backend: 'local', mounts: [] }) },
          {
            posture: posture({}),
            buildError: 'boom',
          },
        ),
      );
      expect(await inj.inject({ personalityId: 'p' } as never)).not.toBeNull();
      expect(await inj.inject({ personalityId: 'p' } as never)).toBeNull();
      expect(await inj.inject({ personalityId: 'p' } as never)).toBeNull();
    });
  });
});
