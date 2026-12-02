// Sandbox evaluation mode for harness variants (plan 05 Task H1, D9): `evolution.evalMode: sandbox`.
//
// Enforcers (rule 12), pinned by `__tests__/variant-sandbox-mode.test.ts`:
//   - refuse unless attested ... `sandboxEvalRefusal`, the one predicate (S2: `isStrictAttestation`,
//                                never `backend.name`), run by `applySandboxEval` before a loop is
//                                returned, and by the gated `ExecRouted.route` on every exec call.
//   - only exec-routed tools run  `confineToSandbox`: a call runs for real only when the registry
//                                still holds the exact Tool object compose-tools built on the exec
//                                route (`ExecRouted.tools`, identity) and no plugin registered it;
//                                every other call dispatched through `executeParallel` is sent with
//                                `dryRun: true` (core stubs it, packages/core/src/tool-registry.ts).
//
// LIMITATIONS: the turn-end memory flush calls `memory_write` directly, not through
// `executeParallel`, so it is not stubbed; it writes into the read-only overlay and memory
// provider like any replay arm. `process_*` tools are built on the process route, not the exec
// route, so they stay stubs.

import type { DefaultToolRegistry } from '@ethosagent/core';
import {
  EthosError,
  type ExecutionRoute,
  type ExecutionRouter,
  isStrictAttestation,
  type SandboxWorkloadKind,
  type Tool,
} from '@ethosagent/types';
import type { SandboxRuntime } from './compose-sandbox';
import { workloadFallbackOf } from './sandbox-workload-router';

/** `details.refusal` of every sandbox-evaluation refusal. */
export const SANDBOX_NOT_ATTESTED = 'sandbox_not_attested';

/**
 * Why `route` cannot run a variant's evaluation, or `null` when it can. S2: a failed or absent
 * attestation is untrusted, and anything short of strict is treated as the host.
 */
export function sandboxEvalRefusal(
  route: ExecutionRoute,
  workloads: readonly SandboxWorkloadKind[],
): string | null {
  const backend = route.backend;
  if (!backend) {
    return `no sandbox backend runs this personality's commands${
      route.hostExecForbiddenMessage ? ` (${route.hostExecForbiddenMessage})` : ''
    }`;
  }
  const attestation = backend.attest?.();
  if (!attestation) return `backend "${backend.name}" returns no attestation`;
  if (!isStrictAttestation(attestation)) {
    const missing = Object.entries(attestation)
      .filter(([, v]) => v !== true)
      .map(([k]) => k);
    return `backend "${backend.name}" attests partial confinement (not attested: ${missing.join(', ')})`;
  }
  if (workloadFallbackOf(backend) !== undefined && !workloads.includes('evals')) {
    return 'execution.sandbox.workloads does not list evals, so eval commands would not run in the sandbox';
  }
  return null;
}

/**
 * The exec route and the tools compose-tools built on it. `route` is what those tools resolve per
 * call; once `confine` is set it answers a refused route with `hostExecForbidden` and no backend,
 * so the check and the exec read the SAME resolution (no window between them).
 */
export interface ExecRouted {
  route: ExecutionRouter;
  /** The route before any gate: what the up-front refusal reads. */
  unconfined: ExecutionRouter;
  /** Exactly the Tool objects built on `route`, compared by identity. */
  tools: ReadonlySet<Tool>;
  /** Register `built` (the tools constructed on `route`) and remember each object. */
  register(registry: Pick<DefaultToolRegistry, 'register'>, built: readonly Tool[]): void;
  confine(refuse: (route: ExecutionRoute) => string | null): void;
}

export function createExecRouted(exec: ExecutionRouter): ExecRouted {
  const tools = new Set<Tool>();
  let refuse: ((route: ExecutionRoute) => string | null) | undefined;
  return {
    unconfined: exec,
    tools,
    register: (registry, built) => {
      for (const t of built) {
        tools.add(t);
        registry.register(t);
      }
    },
    confine: (fn) => {
      refuse = fn;
    },
    route: async (personalityId) => {
      const route = await exec(personalityId);
      const why = refuse?.(route) ?? null;
      if (why === null) return route;
      return {
        ...(route.personality ? { personality: route.personality } : {}),
        hostExecForbidden: true,
        hostExecForbiddenMessage: `sandbox evaluation refused: ${why}`,
      };
    },
  };
}

/** Wrap this loop's `executeParallel`: exec-routed built-ins run, every other call is a dry-run stub. */
export function confineToSandbox(registry: DefaultToolRegistry, execRouted: ExecRouted): void {
  const inner = registry.executeParallel.bind(registry);
  const runsForReal = (name: string): boolean => {
    const tool = registry.get(name);
    return (
      tool !== undefined && execRouted.tools.has(tool) && registry.getPluginId(name) === undefined
    );
  };
  registry.executeParallel = async (calls, ctx, ...rest) => {
    const real = calls.filter((c) => runsForReal(c.name));
    const stub = calls.filter((c) => !runsForReal(c.name));
    const share = (n: number) => Math.floor((ctx.resultBudgetChars * n) / calls.length);
    const [realResults, stubResults] = await Promise.all([
      real.length === 0
        ? []
        : inner(real, { ...ctx, resultBudgetChars: share(real.length) }, ...rest),
      stub.length === 0
        ? []
        : inner(stub, { ...ctx, dryRun: true, resultBudgetChars: share(stub.length) }, ...rest),
    ]);
    const byId = new Map([...realResults, ...stubResults].map((r) => [r.toolCallId, r]));
    return calls.flatMap((c) => byId.get(c.toolCallId) ?? []);
  };
}

/** What `applySandboxEval` reads from a built runtime (`CreateAgentLoopResult`). */
export interface SandboxEvalRuntime {
  execRouted: ExecRouted;
  sandbox: Pick<SandboxRuntime, 'workloads'>;
  toolRegistry: DefaultToolRegistry;
}

/**
 * Refuse (`sandbox_not_attested`) unless `personalityId`'s exec route attests strict, then gate
 * the route and confine the registry. The caller disposes the runtime when this throws.
 */
export async function applySandboxEval(
  runtime: SandboxEvalRuntime,
  personalityId: string,
): Promise<void> {
  const workloads = runtime.sandbox.workloads;
  const refusal = sandboxEvalRefusal(await runtime.execRouted.unconfined(personalityId), workloads);
  if (refusal !== null) {
    throw new EthosError({
      code: 'NOT_CONFIGURED',
      cause: `Sandbox evaluation refused for "${personalityId}": ${refusal}.`,
      action:
        'Route the personality to a sandbox whose attestation is strict (`execution.sandbox.for.<id>`), or set `evolution.evalMode: dry`.',
      details: { refusal: SANDBOX_NOT_ATTESTED },
    });
  }
  runtime.execRouted.confine((route) => sandboxEvalRefusal(route, workloads));
  confineToSandbox(runtime.toolRegistry, runtime.execRouted);
}
