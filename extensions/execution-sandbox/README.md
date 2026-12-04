# @ethosagent/execution-sandbox

## Purpose

Cloud sandbox execution over any `SandboxProvider` (packages/types/src/sandbox-provider.ts; plan 08). A provider is a thin adapter that creates, runs in, hibernates, restores and destroys boxes. This package holds everything security-relevant around it, in one place: the lifecycle manager, the reapers, the egress plan, per-exec secrets and their scrub, snapshot-mode choice, compute cost, the git seed engine, the fake provider and the provider contract kit.

## Public surface

| Entry | Export | Kind | One line |
|---|---|---|---|
| `.` | `SandboxLifecycleManager` | class | The single owner of provider lifecycle calls and ledger writes; per-key serialised create/restore/hibernate/destroy. |
| `.` | `SandboxExecutionBackend` | class | `ExecutionBackend` over the manager; needs `ExecOpts.workspaceKey`. |
| `.` | `SandboxIdleReaper`, `SandboxOrphanReaper` | classes | Idle hibernation (60 s) and tag-based orphan/retention sweeps (15 min). |
| `.` | `egressPlan`, `chooseSnapshotMode`, `scrubInjected`, `createInjectedScrubber`, `retentionFor`, `activeSeconds` | functions | Pure policies. |
| `.` | `createSeedEngine`, `resolveRemoteRef` | functions | Git seeding (plan 08 S7). |
| `.` | `ActivityFeed`, `ActivityReader`, `SandboxActivityEvent`, `scrubbedActivity` | class, types, function | The activity feed (Task 1.5.1): one per runtime, built by `composeSandbox` and shared by every manager (`SandboxManagerOptions.activity`); `scrubbedActivity` is the edge reader. |
| `.` | `createSandboxInspector`, `formatActivity`, `SANDBOX_WORKSPACE_ROOT` | function, constant | The read side of `sandbox_inspect` (Task 1.5.2) and the one workspace root. |
| `.` | `SandboxLedgerPort` and row types, `DefaultSandboxProviderRegistry` | types, class | The ledger port its SQLite store implements; the provider registry. |
| `./testing` | `createFakeSandboxProvider`, `createMemoryLedger`, `collectExec` | functions | Test doubles; the fake never touches the host. |
| `./conformance` | `runSandboxProviderConformance`, `sandboxProviderConformanceCases`, `ledgerPortSuite` | functions | The contract kit for provider authors (devDependency only). |

## Seam

Archcheck layer `extensions`; imports `@ethosagent/types`, `pricing`, `idle-watcher` and `safety-redact`. Wiring composes it in `composeSandbox` (packages/wiring/src/compose-sandbox.ts): one manager and one backend per provider, the live policy getter, and the reapers. Nothing here reads config or `process.env`. Enforcers:

- No env at create: the `SandboxSpec` type has no env field; kit case `create-carries-no-secrets` (`src/conformance.ts`).
- No secret in a memory snapshot: `chooseSnapshotMode` (`src/snapshot-mode.ts`), `src/__tests__/snapshot-mode.test.ts`.
- Output scrub: `createInjectedScrubber` / `scrubInjected` (`src/secret-scrub.ts`), `src/__tests__/secret-scrub.test.ts`.
- No seed credential persists: the clone command in `src/seed.ts`, kit case `seed-no-credential-persists`, `src/__tests__/conformance-negative.test.ts`.
- Egress fails safe: `egressPlan` (`src/egress.ts`), `src/__tests__/egress.test.ts`.
- An egress-`none` provider gets no box without `acceptUnfilteredEgress`: `withEgressGuard` (`src/egress-guard.ts`), applied in `managerFor` and before the startup probe; pinned by `src/__tests__/egress-guard.test.ts` and `packages/wiring/src/__tests__/sandbox-egress-guard.test.ts`.
- A hostname deny on a provider that cannot deny hostnames runs blocked, `honoured: false`; `egressDeny` never exceeds the probed `egress`: `egressPlan` / `denyShortfall` (`src/egress.ts`), `effectiveCapabilities` (`src/probe.ts`), `src/__tests__/egress.test.ts`, `src/__tests__/probe.test.ts`.
- `deleteSnapshot` reaches the provider through every wrapper, and a provider without it still forgets the seed row with no throw: `src/__tests__/forward-optional.test.ts`, `src/__tests__/orphan-reaper.test.ts`.
- Exec-end checkpoints (Modal's default): `src/checkpoint.ts` (`ExecEndCheckpoints`), `src/__tests__/checkpoint.test.ts`.
- Single owner: `SandboxLifecycleManager`, `src/__tests__/single-owner.test.ts`.
- Dispose hibernates and never destroys: `SandboxExecutionBackend.dispose`, `src/__tests__/backend.test.ts`.
- Orphan reaping touches only this deployment's boxes: `SandboxOrphanReaper.sweep`, kit case `orphan-reap-own-only`.
- The fake never touches the host: the scan in `src/__tests__/fake-provider.test.ts`.
- No `process.env`: `src/__tests__/no-process-env.test.ts`.
- Activity feed: bounded per key (`bufferLines`, 4 KiB lines, 64 keys) and fed only scrubbed text by the backend, then `redactString` (`ActivityFeed`, `src/activity-feed.ts`); only manager.ts, backend.ts and activity-feed.ts reach the recorder. `activity-feed.test.ts`, `backend-activity.test.ts`, `manager-activity.test.ts`, `single-owner.test.ts`.
- Inspect reads through `withReadLease` only (exec and readFile; a hibernate or destroy waits for it; no wake unless asked): `src/inspect.ts`, `src/read-lease.ts`, `inspector.test.ts`.

Limitations: the activity feed is in memory and per process (a restart empties it, `ethos sandbox` in another process sees none) and its pattern redaction of unbound secrets is best-effort. Lifecycle steps on one workspace key are serialised (`KeyLanes.serial`, `src/key-lanes.ts`), but commands on the same key run concurrently, so a goal's delegated children can overwrite each other's files. A command can write a secret it received into a file, and a filesystem snapshot keeps that file (until Wave 4's proxy on E2B and Vercel); Ethos does not scan the workspace. A box's isolation is the provider's, not Ethos's. `ssh` seed URLs never reuse a seed snapshot. The port has no snapshot-delete method, so expired seed snapshots are forgotten in the ledger and left to the provider's `snapshotTtlMs`.

## Conformance kit

`runSandboxProviderConformance(factory, options)` (`src/conformance.ts`) takes `ConformanceOptions`: `live`, `seed`, `spec`, `egressProbe`, `proxy` and `fakeNetwork` (the provider has the fake's `curl`, which enables `restore-applies-changed-egress` without `live`). `ConformanceCase.when(caps, provider?)` sees the provider, so a case can skip itself when an optional method is absent. The closeout cases are in `src/conformance-closeout.ts`, with negative controls in `src/__tests__/conformance-closeout-negative.test.ts`:

- `snapshot-delete-idempotent`: a second `deleteSnapshot` resolves, and a create from the deleted ref fails with `snapshot_expired` or `not_found`.
- `egress-deny-honest`: no plan claims `honoured` for a hostname or CIDR deny that the `egressDeny` flag (else `egress`) cannot express.
- `restore-applies-changed-egress`: a restore with a new allowlist opens the new host and keeps the old one blocked, or refuses with `unsupported`.

## Testing

```
pnpm vitest run extensions/execution-sandbox
```
