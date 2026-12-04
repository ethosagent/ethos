// The serving process's live `SandboxRuntime`, borrowed by web-api (plan 08
// Wave 1.5, open question 2). The runtime belongs to the agent loop that runs
// the execs (`CreateAgentLoopResult.sandbox`, built once in
// packages/wiring/src/build-infrastructure.ts and disposed with the loop): a
// second `composeSandbox` on the same `sandboxes.db` would be a second owner
// of the ledger and would see an empty activity feed (plan 08 S4). So hosts
// hand the loop's runtime to `createWebApi({ sandbox })` (or `bindAgentLoop`'s
// `extras.sandbox` after onboarding boots a loop), and web-api only reads it
// through this getter. It never disposes it. Absent (a host without a loop,
// `ethos gateway` with no web API): every consumer falls back to its
// read-only path, e.g. the Settings catalog opens its own short-lived ledger
// handle for metrics (`readSandboxMetrics`). Pinned by
// `__tests__/services/sandbox-runtime-borrow.test.ts`.

import type { SandboxRuntime } from '@ethosagent/wiring';

export type { SandboxRuntime };

/** Resolves the borrowed runtime per call, so one bound after construction is seen. */
export type SandboxRuntimeSource = () => SandboxRuntime | undefined;
