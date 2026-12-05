// The fixers `apply_remedy` can run (plan actionable-failures §4.8, D6/D8).
//
// Every command is REBUILT FROM CONFIG here. Nothing in this module reads a command from the tool's
// args, the remedy text or the client: `planRemedyFix` takes the remedy ID and the config's own
// values, and the plan it returns carries the exact command (shown in the approval modal by
// `describeRemedyFix`) and the function that runs it. An id with no entry is refused. Pinned by
// __tests__/remedy-fixers.test.ts.

import { dockerImageRefError } from '@ethosagent/config';

export interface RemedyFixIO {
  signal: AbortSignal;
  /** Progress for the user. */
  onProgress(message: string): void;
}

export interface RemedyFixPlan {
  id: string;
  /** One line for the approval modal. */
  summary: string;
  /** The exact command `run` executes (display only; `run` does not parse it). */
  command: string;
  /** Throws on failure, with the command's own output in the message. */
  run(io: RemedyFixIO): Promise<string>;
}

export type RemedyFixResult = { ok: true; plan: RemedyFixPlan } | { ok: false; refusal: string };

export interface RemedyFixerDeps {
  /** `execution.docker.image` from config. */
  dockerImage?: string | undefined;
  /** `pullDockerImage` (execution-docker), injected so tests never pull. */
  pullImage(
    ref: string,
    io: { signal: AbortSignal; onProgress: (line: string) => void },
  ): Promise<{ ok: boolean; output: string }>;
}

type Fixer = (deps: RemedyFixerDeps) => RemedyFixResult;

const dockerImageNotPulled: Fixer = (deps) => {
  const ref = deps.dockerImage;
  if (!ref) {
    return {
      ok: false,
      refusal: 'No execution.docker.image is configured, so there is nothing to pull.',
    };
  }
  // The config parser's own grammar (`dockerImageRefError`): `<repo>@sha256:<64 hex>`, no whitespace, no
  // leading `-`. Re-checked here because config can be edited by hand, and a ref must never reach
  // `docker pull` as a flag (pullDockerImage also passes `--`).
  if (ref !== ref.trim() || dockerImageRefError(ref) !== null) {
    return {
      ok: false,
      refusal: `execution.docker.image "${ref.slice(0, 120)}" is not a digest-pinned image reference (<image>@sha256:<64 hex digits>); refusing to pull it.`,
    };
  }
  return {
    ok: true,
    plan: {
      id: 'DOCKER_IMAGE_NOT_PULLED',
      summary:
        'Pull the sandbox image into the local Docker cache of the host running Ethos. It is the digest-pinned image from config.yaml, so it cannot change what runs.',
      command: `docker pull ${ref}`,
      async run(io) {
        const r = await deps.pullImage(ref, io);
        if (!r.ok) throw new Error(`docker pull failed: ${r.output}`);
        // Truthful about what ran (K9): the CONFIGURED image, which may differ from a plugin remedy's own command.
        return `Pulled the configured sandbox image ${ref}.`;
      },
    },
  };
};

/** Remedy id -> fixer. v1: one entry (D6). Add a fixer only for an idempotent, deterministic, non-destructive fix. */
export const REMEDY_FIXERS: Readonly<Record<string, Fixer>> = Object.freeze({
  DOCKER_IMAGE_NOT_PULLED: dockerImageNotPulled,
});

/** The plan for `id`, or a refusal. An id that is not an own key of `REMEDY_FIXERS` is refused. */
export function planRemedyFix(id: string, deps: RemedyFixerDeps): RemedyFixResult {
  const fixer = Object.hasOwn(REMEDY_FIXERS, id) ? REMEDY_FIXERS[id] : undefined;
  if (!fixer) {
    return { ok: false, refusal: `No fixer exists for remedy id "${id.slice(0, 64)}".` };
  }
  return fixer(deps);
}

/**
 * What the approval modal shows for `id`: the summary and the exact command, derived from the same
 * plan `apply_remedy` will run. `null` when the fix cannot run (unknown id, unpinned or absent image).
 */
export function describeRemedyFix(
  id: string,
  dockerImage: string | undefined,
): { summary: string; command: string } | null {
  const r = planRemedyFix(id, {
    dockerImage,
    pullImage: async () => ({ ok: false, output: 'describe only' }),
  });
  return r.ok ? { summary: r.plan.summary, command: r.plan.command } : null;
}
