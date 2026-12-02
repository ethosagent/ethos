// Sandbox evaluation mode for harness variants (plan 05 Task H1, D9): `evolution.evalMode: sandbox`.
//
// A dry run synthesizes every tool result, so a toolset change that removes a tool can look good
// (plan 05 "Dry-run blind spot"). Sandbox mode runs the exec tools for real, but ONLY on a backend
// whose attestation is strict (ARCHITECTURE.md §V S2), and keeps every other tool a dry-run stub.
//
// Enforcers, by guarantee (rule 12):
//   - refuse unless attested .... `sandboxEvalRefusal` below, the ONE predicate: the route's backend
//                                 must exist, return an attestation, pass `isStrictAttestation`
//                                 (packages/types/src/sandbox.ts) and, when it is a workload-routed
//                                 sandbox, route `evals` to the box. It keys on the attestation,
//                                 never on `backend.name`. `createVariantLoop` (evolution.ts) calls
//                                 it before returning a loop; `confineToSandbox` again per batch.
//   - only exec tools run ....... `confineToSandbox`: calls named in `SANDBOX_EVAL_EXEC_TOOLS` go to
//                                 the registry unchanged (they resolve the same `ExecutionRouter`
//                                 route); every other call is dispatched with `dryRun: true`, which
//                                 `DefaultToolRegistry.executeParallel` (packages/core/src/tool-registry.ts)
//                                 answers with `synthesizeDryRunResult` without calling the tool.
//   Pinned by `__tests__/variant-sandbox-mode.test.ts`.
//
// LIMITATIONS: `SANDBOX_EVAL_EXEC_TOOLS` is a by-name list of the tools compose-tools.ts builds on
// `routing.exec` (`createTerminalTools`, `composeCode`); a new router-backed tool stays a stub until
// it is added here. Web, browser, file, memory and messaging tools are never measured for real.

import type { DefaultToolRegistry } from '@ethosagent/core';
import {
  EthosError,
  type ExecutionRoute,
  type ExecutionRouter,
  isStrictAttestation,
  type SandboxAttestation,
  type SandboxWorkloadKind,
  type ToolResult,
} from '@ethosagent/types';
import { workloadFallbackOf } from './sandbox-workload-router';

/** The tools that execute through the per-turn `ExecutionRouter` (`routing.exec`, compose-tools.ts). */
export const SANDBOX_EVAL_EXEC_TOOLS: ReadonlySet<string> = new Set([
  'terminal',
  'run_code',
  'run_tests',
  'lint',
]);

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
  const attestation: SandboxAttestation | undefined = backend.attest?.();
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

export function sandboxNotAttestedError(personalityId: string, cause: string): EthosError {
  return new EthosError({
    code: 'NOT_CONFIGURED',
    cause: `Sandbox evaluation refused for "${personalityId}": ${cause}.`,
    action:
      'Route the personality to a sandbox whose attestation is strict (`execution.sandbox.for.<id>`), or set `evolution.evalMode: dry`.',
    details: { refusal: SANDBOX_NOT_ATTESTED },
  });
}

type Call = { toolCallId: string; name: string; args: unknown };

/**
 * Wrap `registry.executeParallel` on this one loop's registry: exec tools run only while the
 * route still attests (re-checked per batch, since a sandbox posture is re-resolved per turn), and
 * every other call is a dry-run stub. The result budget is split by share of calls, so the two
 * sub-batches together never exceed the turn's budget.
 */
export function confineToSandbox(
  registry: DefaultToolRegistry,
  deps: {
    route: ExecutionRouter;
    workloads: readonly SandboxWorkloadKind[];
    personalityId: string;
  },
): void {
  const inner = registry.executeParallel.bind(registry);
  registry.executeParallel = async (calls, ctx, ...rest) => {
    const exec = calls.filter((c) => SANDBOX_EVAL_EXEC_TOOLS.has(c.name));
    const stub = calls.filter((c) => !SANDBOX_EVAL_EXEC_TOOLS.has(c.name));
    const share = (n: number) => Math.floor((ctx.resultBudgetChars * n) / calls.length);
    const runExec = async (batch: Call[]) => {
      if (batch.length === 0) return [];
      const route = await deps.route(ctx.personalityId ?? deps.personalityId);
      const refusal = sandboxEvalRefusal(route, deps.workloads);
      if (refusal === null) {
        return inner(batch, { ...ctx, resultBudgetChars: share(batch.length) }, ...rest);
      }
      const result: ToolResult = {
        ok: false,
        error: `sandbox evaluation: ${refusal}`,
        code: 'not_available',
      };
      return batch.map((c) => ({ toolCallId: c.toolCallId, name: c.name, result }));
    };
    const [execResults, stubResults] = await Promise.all([
      runExec(exec),
      stub.length === 0
        ? []
        : inner(stub, { ...ctx, dryRun: true, resultBudgetChars: share(stub.length) }, ...rest),
    ]);
    const byId = new Map([...execResults, ...stubResults].map((r) => [r.toolCallId, r]));
    return calls.flatMap((c) => byId.get(c.toolCallId) ?? []);
  };
}
