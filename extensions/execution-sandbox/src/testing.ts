// @ethosagent/execution-sandbox/testing — test doubles for the sandbox
// layer: the fake provider (plan 08 S5), the in-memory ledger, and a helper
// that drains an exec stream. Nothing here may import vitest: wiring bundles
// this entry into the CLI. The vitest-based ledger contract suite is exported
// from `./conformance` instead.

export { type CollectedExec, collectExec } from './exec-stream';
export type { FakeGitRemote } from './fake/git';
export type { FakeUpstreamRequest } from './fake/net';
export {
  createFakeSandboxProvider,
  type FakeCall,
  type FakeSandboxOptions,
  type FakeSandboxProvider,
} from './fake/provider';
export { createMemoryLedger } from './memory-ledger';
