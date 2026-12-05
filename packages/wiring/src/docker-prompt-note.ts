// The docker prompt note (plan actionable-failures §4.5, D10). The docker twin of the ssh note
// (`createRemoteExecutionInjector`, compose-tools.ts) and the sandbox note (`sandboxNoteInjector`):
// on a docker posture the exec tools run in a confined Linux container, and the model must know
// that host programs, the Docker CLI and the Docker socket are not reachable there BY DESIGN
// (refused mounts: `isForbiddenMount` / `FORBIDDEN_MOUNT_ROOTS` in extensions/execution-docker;
// pinned by its docker.test.ts forbidden-mount cases). Without the note the model guessed (Case 2).
//
// Static per personality (network and mounts come from config via `resolveExecutionPosture`), so the
// cached prompt prefix stays byte-identical across turns (pinned by
// packages/core/src/__tests__/prompt-prefix-stability.test.ts and, for the text itself, by
// `__tests__/docker-prompt-note.test.ts`). Registered in compose-tools.ts beside `sandboxNoteInjector`.

import { ForbiddenMountError } from '@ethosagent/execution-docker';
import type {
  ContextInjector,
  ExecutionBackend,
  ExecutionPosture,
  InjectionResult,
  MountSpec,
  PersonalityConfig,
  PromptContext,
} from '@ethosagent/types';

export interface DockerNoteTarget {
  networkMode: 'none' | 'bridge';
  mounts: readonly MountSpec[];
}

export function dockerNoteContent(t: DockerNoteTarget): string {
  const visible =
    t.mounts.length === 0
      ? 'No host path is visible in the container.'
      : `Only these host paths are visible there: ${t.mounts
          .map((m) => `${m.hostPath} (${m.mode === 'rw' ? 'read-write' : 'read-only'})`)
          .join(', ')}.`;
  return [
    '## Docker sandbox execution',
    `Your \`terminal\`, \`run_code\`, \`run_tests\`, \`lint\` and \`process_*\` tools run in a confined Linux container on the host that runs Ethos: no added capabilities, your host uid, network ${t.networkMode}.`,
    visible,
    "Host programs (including macOS binaries and host-installed apps), the Docker CLI and the Docker socket are not reachable there, by design. Never suggest mounting the Docker socket, installing Docker in the sandbox, or changing `DOCKER_HOST`. If a task needs a host program, say it is not available to this personality's sandbox.",
    'Errors about starting the sandbox come from the host side and carry an `[ethos remedy ...]` block when Ethos knows the fix.',
  ].join('\n');
}

/**
 * The injector compose-tools registers. It reads the SAME turn resolution the exec tools use
 * (`ExecutionRouting.resolveTurn`), so the note appears exactly when a turn's posture is an
 * unrefused `docker` with a built docker backend, and never for local, ssh, sandbox, none or a
 * refusal (`dockerAbsent`).
 *
 * Mounts come from `backend.mountsFor(person)`, the call the container's `docker run` uses
 * (extensions/execution-docker `mountsFor`; the SessionManager wrapper delegates). The posture
 * from `resolveExecutionPosture` carries none, so reading it would claim "no host path is
 * visible" for every personality. A `ForbiddenMountError` means the exec tools refuse this
 * personality, so there is no note.
 *
 * Resilience: the last note rendered per personality is remembered. A TRANSIENT failure (the
 * backend failed to build, `resolveTurn` threw, `mountsFor` threw something other than a
 * forbidden mount) returns that note instead of flipping it off for a turn, which would change
 * the cached prompt prefix twice. A DEFINITIVE answer (another posture, a refusal, a forbidden
 * mount) clears it. Pinned by `__tests__/docker-prompt-note.test.ts`.
 */
export function dockerNoteInjector(routing: {
  resolveTurn(id: string): Promise<
    | {
        person?: PersonalityConfig;
        backend?: Pick<ExecutionBackend, 'name' | 'mountsFor'>;
        posture: ExecutionPosture;
        buildError?: string;
      }
    | undefined
  >;
}): ContextInjector {
  const lastNote = new Map<string, string>();
  const definitive = (id: string): null => {
    lastNote.delete(id);
    return null;
  };
  return {
    id: 'docker-execution',
    priority: 30,
    shouldInject: (ctx: PromptContext) => ctx.personalityId !== undefined,
    async inject(ctx: PromptContext): Promise<InjectionResult | null> {
      const id = ctx.personalityId;
      if (id === undefined) return null;
      const remembered = (): InjectionResult | null => {
        const note = lastNote.get(id);
        return note === undefined ? null : { content: note };
      };
      try {
        const turn = await routing.resolveTurn(id);
        const p = turn?.posture;
        if (!turn || p?.backend !== 'docker' || p.dockerAbsent) return definitive(id);
        // Docker posture, no backend: a build failure is transient; anything else is a refusal.
        if (!turn.backend) return turn.buildError !== undefined ? remembered() : definitive(id);
        if (turn.backend.name !== 'docker' || !turn.person) return definitive(id);
        let mounts: MountSpec[];
        try {
          mounts = turn.backend.mountsFor(turn.person);
        } catch (err) {
          return err instanceof ForbiddenMountError ? definitive(id) : remembered();
        }
        const content = dockerNoteContent({ networkMode: p.networkMode, mounts });
        lastNote.set(id, content);
        return { content };
      } catch {
        return remembered();
      }
    },
  };
}
