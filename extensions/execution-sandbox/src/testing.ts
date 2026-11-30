// @ethosagent/execution-sandbox/testing — test doubles for the sandbox
// layer: the fake provider (plan 08 S5), the in-memory ledger, the shared
// ledger contract suite, and a helper that drains an exec stream.

export { type CollectedExec, collectExec } from './exec-stream';
export type { FakeGitRemote } from './fake/git';
export type { FakeUpstreamRequest } from './fake/net';
export {
  createFakeSandboxProvider,
  type FakeCall,
  type FakeSandboxOptions,
  type FakeSandboxProvider,
} from './fake/provider';
export { ledgerPortSuite } from './ledger-port-suite';
export { createMemoryLedger } from './memory-ledger';
