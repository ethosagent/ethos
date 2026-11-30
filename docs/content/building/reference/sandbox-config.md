---
title: Sandbox composition reference
description: Where each execution.sandbox key is read in wiring, the runtime composeSandbox returns, the posture refusals, and the files that enforce them.
kind: reference
audience: developer
slug: sandbox-config
updated: 2026-11-29
---

## Synopsis {#synopsis}

`composeSandbox` in [packages/wiring/src/compose-sandbox.ts](https://github.com/ethosagent/ethos/blob/main/packages/wiring/src/compose-sandbox.ts) turns the `execution.sandbox.*` block into a `SandboxRuntime`: the provider registry's built-ins, the `sandboxes.db` ledger, one `SandboxLifecycleManager` and one `SandboxExecutionBackend` per provider, and the reapers. `buildInfrastructure` builds it once per agent loop. The operator keys are listed in the [config.yaml sandbox reference](../../using/reference/config-yaml/sandbox.md#execution-sandbox).

## Where each key is read {#keys}

| Key | Read by | Applies |
|---|---|---|
| `execution.remote`, `execution.sandbox.provider`, `execution.sandbox.for.<id>` | `SandboxRuntime.postureInput` → `sandboxProviderFor` in `resolve-execution-posture.ts` | loop build |
| `execution.sandbox.region` | `sandboxRefusal` (posture) and the manager's create spec | loop build |
| `execution.sandbox.egress.allow` | `egressPlan` ceiling, per exec through `SandboxBackendOptions.egressFor` | loop build |
| `execution.sandbox.template`, `cpu`, `memoryMb` | the manager's create spec | loop build |
| `execution.sandbox.env.<NAME>` | `secretRefFromValue` at backend build; resolved per exec by `SandboxExecutionBackend.resolveBindings` | loop build |
| `execution.sandbox.proxy.<NAME>.*` | `resolveSandboxProxy` at runtime build; rules resolved per bind by `withCredentialProxy`; names excluded from exec env by `SandboxBackendOptions.proxied` | loop build |
| `idleMinutes` | `SandboxIdleReaper` policy getter | live, next 60 s tick |
| `backstopExtraMinutes` | `SandboxManagerOptions.policy` (`backstopIdleMs` = idle + extra) | live, next create or touch |
| `maxCostUsd` | `SandboxManagerOptions.policy`, before every exec | live, next exec |
| `retainHours` | `createSandboxGoalPort` at goal end, after a policy refresh | live, next goal end |
| `snapshotTtlHours` | The seed engine's `snapshotTtlMs` getter: a seed snapshot row expires at the sooner of this and the provider's own expiry (`createSeedEngine`, extensions/execution-sandbox/src/seed.ts) | live, next capture |
| `execution.sandbox.activity.bufferLines` | `SandboxPolicy.activityBufferLines` (`policyOf`, `sandbox-policy.ts`); default 500, 50-5000, clamped with a warning (`buildSandbox`) | live, next activity append |
| `execution.sandbox.workloads` | `SandboxRuntime.workloads` → `sandboxRouteBackend` | loop build |
| `execution.sandbox.seed.git.url`, `.ref`, `.depth`, `.reuseSnapshot` | one `createSeedEngine` per runtime, passed to every manager | loop build |
| `execution.sandbox.seed.git.tokenSecret` | stays a `${secrets:execution/sandbox/git_token}` reference; resolved per create, reaching the box only in the clone exec's env | loop build |

The live keys go through `createSandboxPolicySource` in [packages/wiring/src/sandbox-policy.ts](https://github.com/ethosagent/ethos/blob/main/packages/wiring/src/sandbox-policy.ts), which re-reads `<dataDir>/config.yaml` only when `Storage.mtime` moved. Pinned by `packages/wiring/src/__tests__/sandbox-policy.test.ts`.

## Posture precedence and refusals {#posture}

| Order | Condition | Posture |
|---|---|---|
| 1 | personality `execution: none` | `none` |
| 2 | `execution.sandbox.for.<id>` set and the personality has an exec tool or `execution: remote` | `sandbox`, that provider |
| 3 | `execution: remote` and `execution.remote: sandbox` | `sandbox`, `execution.sandbox.provider` |
| 4 | otherwise | the ssh, docker or local rule |

| `sandboxRefused.reason` | Meaning |
|---|---|
| `unconfigured` | Order 3 matched and no `execution.sandbox.provider` is set. |
| `provider-unknown` | The registry has no provider by that name (the `fake` without `ETHOS_SANDBOX_FAKE=1`). |
| `credentials-missing` | `SandboxPostureInput.sandboxAvailable` is false. Wave 0 providers need none. |
| `region-unsupported` | A region is set and the provider's `capabilities.regions` cannot pin it. |
| `credential-proxy-unsupported` | A `proxy.<NAME>` binding is enabled and the provider cannot proxy (`credentialProxySupported` false). The secret is never put in the env instead. |

A refused posture builds no backend, so `resolveExecRefusal` ([packages/wiring/src/exec-refusal.ts](https://github.com/ethosagent/ethos/blob/main/packages/wiring/src/exec-refusal.ts)) makes exec tools refuse with `sandboxRefused.message`. A sandbox posture never carries `hostFallback`, mounts or an ssh target. Pinned by `packages/wiring/src/__tests__/sandbox-posture.test.ts`.

## SandboxRuntime {#sandbox-runtime}

| Member | Returns |
|---|---|
| `postureInput()` | The `SandboxPostureInput` the posture resolver reads. |
| `primeConfigured()` | Builds every provider config.yaml names, so capabilities answer synchronously. |
| `startConfigured()` | Builds their managers at boot, which starts the reapers and a first orphan sweep. |
| `backendFor(name)` / `managerFor(name)` | The cached backend or manager for one provider. |
| `rows()` | Every `sandboxes.db` row, all providers, read only. |
| `workloads` / `seedDir` | `execution.sandbox.workloads`; where the seed checks the repo out. |
| `metrics()` | Per-provider restore p50/p95, pause refusals, downgrades and seed snapshots (`providerMetrics`). |
| `release(key)` | Destroys a key's box through its manager; the eval case-end hook (`evalCaseEndRelease`). |
| `setHolder(key, lease)` | Records the goal run lease the backend passes as holder. |
| `transitioning()` | True while any manager has a lifecycle step in flight. |
| `orphanReaperFor(name)` | The provider's `SandboxOrphanReaper`, for `reap --dry-run`. |
| `dispose()` | Stops heartbeats and reapers, then closes the ledger. |

## Lifecycle owners {#owners}

| Concern | Owner |
|---|---|
| Provider `create`, `hibernate`, `restore`, `destroy`, `snapshot` and every ledger write | `SandboxLifecycleManager`; pinned by `extensions/execution-sandbox/src/__tests__/single-owner.test.ts` |
| Disposing sandbox backends (hibernate, no destroy) | `createExecutionRouting().dispose()`; pinned by `sandbox-dispose.test.ts` |
| Closing `sandboxes.db` | `SandboxRuntime.dispose`, registered before the routing so it runs after it |
| The ledger directory | `Storage.mkdir(dataDir)` in `composeSandbox`; `SQLiteSandboxLedger` opens no directory |
| Heartbeat (30 s), idle reaper (60 s), orphan reaper (15 min) | Started together per manager; stopped together in `dispose`; pinned by `compose-sandbox.test.ts` |

## Credential proxy {#credential-proxy}

With any `execution.sandbox.proxy.<NAME>` enabled, `composeSandbox` wraps each manager's provider in `withCredentialProxy` ([extensions/execution-sandbox/src/credential-proxy.ts](https://github.com/ethosagent/ethos/blob/main/extensions/execution-sandbox/src/credential-proxy.ts)). After every create, restore and fork it calls the provider's `bindCredentialProxy(handle, spec.egress, rules)`, with each rule's value resolved from the vault at that moment (`prefix + secret`). A missing vault entry throws `SandboxSecretMissingError`.

| Rule | Enforcer |
|---|---|
| A host the box's egress plan does not allow is refused before the provider is called | `proxyHostsAllowed` |
| A failed bind after create destroys the box and throws; after restore it throws, so no command runs unbound | `withCredentialProxy` |
| A provider that cannot proxy is refused by the posture, the backend build and the decorator | `credentialProxySupported`, `sandboxRefusal`, `SandboxRuntime.backendFor` |
| Errors and `ethos sandbox show` name bindings and hosts only | `scrubInjected` on bind errors; `credentialProxyLine` (packages/wiring/src/sandbox-admin.ts) |

`SandboxRuntime.proxied` lists the enabled bindings (names and hosts); `credentialProxyOf(name)` says whether a built provider can proxy. Pinned by `credential-proxy.test.ts` and `packages/wiring/src/__tests__/sandbox-credential-proxy.test.ts`.

## Workload routing {#workloads}

`sandboxRouteBackend` in [packages/wiring/src/sandbox-workload-router.ts](https://github.com/ethosagent/ethos/blob/main/packages/wiring/src/sandbox-workload-router.ts) wraps the sandbox backend. `SandboxRuntime.workloads` (`execution.sandbox.workloads`, default all four) decides: a key whose kind (`workloadKindOf`) is listed runs in the sandbox, any other key runs on the personality's normal backend, and is refused with `SANDBOX_NORMAL_REFUSAL` when that backend would be the host or is refused. Pinned by `sandbox-workload-router.test.ts`. `session:`, `job:` and `eval:` workspaces are destroyed `retainHours` after their last exec (`retainAfterExec`, enforced by the orphan reaper); `ethos eval` also destroys an `eval:<runId>:…` workspace eagerly at case end (`evalCaseEndRelease`, which logs a refused release instead of failing the case). The model is told which tools run where by the sandbox prompt note (`sandboxNoteInjector`, packages/wiring/src/sandbox-prompt-note.ts): file tools stay on this machine.

**Limitation.** A provider whose snapshots never expire (E2B, `snapshotTtlMs: null`) keeps every seed snapshot on its side: Ethos stops reusing a snapshot after `snapshotTtlHours`, and the orphan reaper forgets its row, but the provider port has no snapshot-delete method, so the image stays on the provider account until deleted there. `ethos doctor` shows the seed-snapshot count per provider and this warning.

## Examples {#examples}

```ts
import { composeSandbox, registerBuiltinSandboxProviders } from '@ethosagent/wiring';
import { DefaultSandboxProviderRegistry } from '@ethosagent/execution-sandbox';
import { FsStorage } from '@ethosagent/storage-fs';
import { noopLogger } from '@ethosagent/logger';

const storage = new FsStorage();
const registry = new DefaultSandboxProviderRegistry();
registerBuiltinSandboxProviders(registry, { devProviders: ['fake'], storage, dataDir: '/tmp/ethos' });
const runtime = composeSandbox({
  sandbox: { for: { engineer: 'fake' } },
  registry,
  dataDir: '/tmp/ethos',
  storage,
  secrets: { get: async () => null, set: async () => {}, delete: async () => {}, list: async () => [] },
  logger: noopLogger,
  startReapers: false,
});
console.log(await runtime.rows());
await runtime.dispose();
```

## See also {#see-also}

- [config.yaml: cloud sandbox keys](../../using/reference/config-yaml/sandbox.md)
- [Run goals in a cloud sandbox](../../using/how-to/sandboxes.md)
- [Sandbox provider governance](../explanation/sandbox-provider-governance.md)
- [Storage interface](storage-interface.md)
