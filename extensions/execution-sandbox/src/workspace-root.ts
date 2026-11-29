// The workspace root inside every box (plan 08 Task 1.5.2, open question 5): where
// the seed clones (`seed.ts`, default dir `${SANDBOX_WORKSPACE_ROOT}/repo`), the fake
// provider's working directory (`fake/provider.ts`) and the only tree
// `sandbox_inspect` reads (`SandboxInspectPort.workspaceRoot`, bound in
// packages/wiring/src/sandbox-inspect.ts). One constant, so the three cannot drift;
// pinned by `__tests__/workspace-root.test.ts`.
export const SANDBOX_WORKSPACE_ROOT = '/workspace';
