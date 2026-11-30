// The gate that decides whether a turn's exec tools may run on THIS host, and
// in whose words they refuse. Moved out of compose-tools.ts unchanged except
// for the `sandbox` posture (plan 08 Task 0.11): an unwired sandbox posture
// refuses like an unwired ssh one, in `sandboxRefused.message`'s words.
// Pinned by __tests__/compose-tools-ssh.test.ts and sandbox-posture.test.ts.

import type { ExecutionPosture, ExecutionRoute } from '@ethosagent/types';
import { LOCAL_FALLBACK_REFUSAL } from './resolve-execution-posture';

/**
 * The refusal a `none` posture speaks with. Its own sentence, in the dialect the
 * other postures already use (`process tools are not routed over ssh in v1`, the
 * resolver's `sshRefused.message`) — never the tools' built-in Docker sentence,
 * which would blame a missing sandbox for a personality that declared it does
 * not run commands at all.
 */
const POSTURE_NONE_REFUSAL =
  'execution posture "none": this personality has no execution backend and does not run commands';

/**
 * What a personality's posture says about running commands on THIS host, and —
 * when the posture has its own words for a refusal — what to say. Exported so
 * the decision is testable on its own: `composeAllTools` needs a whole
 * `InfrastructureResult` to call, and this is the gate that decides whether a
 * shell opens.
 *
 * Three postures refuse:
 *   - `none` — the personality declares that it does not run commands at all.
 *     `execution: none` is loadable from a personality's `config.yaml` and
 *     documented as "execution refused", so falling through to the host
 *     `ScopedProcess` would make the field grant precisely what it denies. Every
 *     other reader of the posture already treats `none` as refusal
 *     (`createCheckRunExec` returns no route; the character sheet's G-EXEC row
 *     reads `n/a`) — this gate was the one that disagreed. It refuses
 *     unconditionally: no backend is ever resolved at this posture, so there is
 *     no wiring for a `backendWired` argument to excuse.
 *   - `docker` with no backend (disableDocker / daemon down) AND a constitution
 *     that forbids the `local` host fallback — the resolver leaves the posture
 *     `docker` with a `dockerAbsent` hard-fail.
 *   - `ssh` with no backend — the personality required `execution: remote` and
 *     this deployment could not honour it, either because nothing is configured
 *     or because the constitution forbids the un-sandboxed remote-host trust
 *     ssh provides. A `remote` requirement never resolves to the host, whatever
 *     the constitution permits, so an `ssh` posture arriving here unwired means
 *     refusal, never silent host.
 *
 * `message: undefined` means the posture has no wording of its own and the
 * tools’ built-in Docker sentence is the right one. The ssh refusals carry the
 * resolver’s own explanation (`sshRefused.message`), because the Docker sentence
 * names Docker, which under an ssh posture is simply false.
 */
export function resolveExecRefusal(
  posture: ExecutionPosture,
  backendWired: boolean,
): { forbidden: boolean; message?: string } {
  if (posture.backend === 'none') return { forbidden: true, message: POSTURE_NONE_REFUSAL };
  // Fails closed: every posture but `local` (and `none`, above) needs a wired backend.
  const forbidden = posture.backend !== 'local' && !backendWired;
  // D3 — a refused docker→local downgrade names the key that would allow it.
  const message =
    posture.sshRefused?.message ??
    posture.sandboxRefused?.message ??
    (posture.dockerAbsent?.consentForbiddenReason === LOCAL_FALLBACK_REFUSAL
      ? LOCAL_FALLBACK_REFUSAL
      : undefined);
  return message !== undefined ? { forbidden, message } : { forbidden };
}

/** The exec tools' own sentence for a refusal that carries no posture wording (tools-terminal). */
const HOST_EXEC_FORBIDDEN =
  'Execution requires a Docker sandbox, but none is available and the constitution forbids running un-sandboxed on the host.';

/**
 * A route whose exec cannot run, with the posture's `sandboxNotRouted` message
 * (`resolveExecutionPosture`, resolve-execution-posture.ts) appended to its refusal. Never adds a
 * backend or changes where a command runs: a refused route stays refused, and a docker route
 * whose posture carries `dockerImageMissing` (every exec of which `MissingDockerImageError`
 * refuses, extensions/execution-docker) is refused here in the same words plus the hint, instead
 * of at the first exec. No `sandboxNotRouted` → `route` unchanged.
 * Pinned by packages/wiring/src/__tests__/sandbox-routing-hint.test.ts.
 */
export function withSandboxRoutingHint(
  route: ExecutionRoute,
  posture: ExecutionPosture,
): ExecutionRoute {
  const hint = posture.sandboxNotRouted?.message;
  if (hint === undefined) return route;
  if (route.backend && posture.dockerImageMissing) {
    const hostExecForbiddenMessage = `${posture.dockerImageMissing.message} ${hint}`;
    const person = route.personality ? { personality: route.personality } : {};
    return { ...person, hostExecForbidden: true, hostExecForbiddenMessage };
  }
  if (route.backend || !route.hostExecForbidden) return route;
  const why = route.hostExecForbiddenMessage ?? HOST_EXEC_FORBIDDEN;
  return { ...route, hostExecForbiddenMessage: `${why} ${hint}` };
}
