// Workload routing on a sandbox posture (plan 08 S8). Each exec's workload
// kind comes from its workspace key (`workloadKindOf`, packages/types): a
// listed kind runs in the sandbox; any other runs on the personality's normal
// backend (the posture `resolveExecutionPosture` gives without the sandbox
// arm). When that normal posture has no built backend (refused, `none`, or
// the host process), the exec is refused with `normalRefusal`: work the
// operator routed to a sandbox never lands on this machine by default.
// The listed kinds are `execution.sandbox.workloads` (default all four,
// `SANDBOX_WORKLOADS` in @ethosagent/config), read from `SandboxRuntime.workloads`.
// Pinned by `__tests__/sandbox-workload-router.test.ts`.

import {
  type DowngradeWindowCall,
  deriveWorkspaceKey,
  type ExecChunk,
  type ExecOpts,
  type ExecSession,
  type ExecutionBackend,
  type ExecutionPosture,
  type MountSpec,
  type SandboxAttestation,
  type SandboxWorkloadKind,
  workloadKindOf,
} from '@ethosagent/types';

import type { SandboxRuntime } from './compose-sandbox';

/** Where a routed backend sends a non-listed workload kind: its normal backend, or a refusal. */
export type WorkloadFallback = 'normal' | 'refused';
const FALLBACK = new WeakMap<ExecutionBackend, WorkloadFallback>();

/**
 * The router's own decision for work outside `execution.sandbox.workloads`, read back from a
 * backend `createWorkloadRoutedBackend` built; `undefined` for any other backend. The sandbox
 * prompt note words its scope sentence from this (sandbox-prompt-note.ts).
 */
export function workloadFallbackOf(backend: unknown): WorkloadFallback | undefined {
  return typeof backend === 'object' && backend !== null
    ? FALLBACK.get(backend as ExecutionBackend)
    : undefined;
}

export function createWorkloadRoutedBackend(opts: {
  sandbox: ExecutionBackend;
  normal: ExecutionBackend | undefined;
  normalRefusal: string;
  workloads: readonly SandboxWorkloadKind[];
}): ExecutionBackend {
  const pick = (key: string | undefined): ExecutionBackend | undefined => {
    const kind = key ? workloadKindOf(key) : null;
    return kind !== null && opts.workloads.includes(kind) ? opts.sandbox : opts.normal;
  };
  const exec = (cmd: string, o: ExecOpts): AsyncIterable<ExecChunk> => {
    const target = pick(o.workspaceKey);
    if (target) return target.exec(cmd, o);
    const refusal = new Error(opts.normalRefusal);
    return { [Symbol.asyncIterator]: () => ({ next: () => Promise.reject(refusal) }) };
  };
  const routed: ExecutionBackend = {
    name: opts.sandbox.name,
    // Remote-ness is the routed target's, per exec: a session key run on docker keeps its cwd.
    isRemote: (key) => pick(key)?.isRemote?.(key) === true,
    isAvailable: () => opts.sandbox.isAvailable(),
    exec,
    spawnSession(personalityId: string): ExecSession {
      return {
        personalityId,
        exec: (cmd, o) => exec(cmd, o ?? {}),
        dispose: async () => undefined,
      };
    },
    mountsFor: (): MountSpec[] => [],
    // A view, not an owner: the routing caches and disposes both backends itself
    // (`createExecutionRouting`, compose-tools.ts), each exactly once.
    dispose: async () => undefined,
  };
  const attest = opts.sandbox.attest?.bind(opts.sandbox);
  if (attest) routed.attest = (): SandboxAttestation => attest();
  FALLBACK.set(routed, opts.normal ? 'normal' : 'refused');
  return routed;
}

/** Why a non-listed workload kind refuses when the personality's normal posture has no backend. */
export const SANDBOX_NORMAL_REFUSAL =
  "execution refused: this kind of work is not in execution.sandbox.workloads, and this personality's normal execution posture has no sandboxed backend here, so this command would run on this machine";

/**
 * The backend a `sandbox` posture's turn runs through, or `undefined` when the
 * posture is refused (the compose path then makes exec tools `not_available`).
 * The raw sandbox backend is put in `cache` so the routing disposes it once.
 */
export async function sandboxRouteBackend(
  runtime: SandboxRuntime | undefined,
  posture: ExecutionPosture,
  buildNormal: () => Promise<ExecutionBackend | undefined>,
  cache: Map<string, ExecutionBackend>,
): Promise<ExecutionBackend | undefined> {
  const provider = posture.sandboxProvider;
  if (!runtime || posture.sandboxRefused || provider === undefined) return undefined;
  const sandbox = await runtime.backendFor(provider);
  cache.set(`sandbox:${provider}`, sandbox);
  // A build failure is carried, the way compose-tools' `turn.buildError` is: the refusal names it.
  let normal: ExecutionBackend | undefined;
  let normalRefusal = SANDBOX_NORMAL_REFUSAL;
  try {
    normal = await buildNormal();
  } catch (err) {
    normalRefusal = err instanceof Error ? err.message : String(err);
  }
  return createWorkloadRoutedBackend({
    sandbox,
    normal,
    normalRefusal,
    workloads: runtime.workloads,
  });
}

/**
 * Whether a call's exec runs in the cloud sandbox: the turn personality's posture is `sandbox`
 * (not refused) and the call's workload kind is one `createWorkloadRoutedBackend` sends to the
 * box. Any other answer is false, so a workload routed to the personality's normal (docker,
 * local) backend is never treated as contained. Fed to `containedExecWindowExempt`
 * (@ethosagent/safety-injection) as the kit's `downgradeWindowExempt` (build-agent-loop.ts).
 * Pinned by `__tests__/sandbox-downgrade.test.ts`.
 */
export function containedInSandbox(
  postureFor: (personalityId: string | undefined) => ExecutionPosture | undefined,
  runtime: Pick<SandboxRuntime, 'workloads'>,
): (call: DowngradeWindowCall) => boolean {
  // Not memoised: the posture is re-resolved per call on purpose, as `resolvePosture` does
  // (compose-tools.ts) — plugin providers and the sandbox policy can change it while the loop lives.
  return (call) => {
    const kind = workloadKindOf(deriveWorkspaceKey(call));
    if (kind === null || !runtime.workloads.includes(kind)) return false;
    const posture = postureFor(call.personalityId);
    return posture?.backend === 'sandbox' && !posture.sandboxRefused;
  };
}
