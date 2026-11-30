# ADR 0013 — Sandbox providers are a new contract, and plugins can register one

## Status

Accepted, 2026-11-29. The maintainer approved the Structural amendment on 2026-11-29 (plan `plan/phases/08-sandbox-providers.md`, decision N1). The RFC for the contract type is [Why is a sandbox provider a new contract type?](../content/building/explanation/sandbox-provider-governance.md). This record covers the contract, the roster entry, the plugin API method and the authoring pattern.

What exists after Task 0.1–0.3 of the plan: the type, its drift gate, the posture widening and the plugin API method. The lifecycle manager, the contract kit and every adapter are later tasks; each row below says which.

## Context

Ethos is adding cloud sandboxes: a goal, an eval case, a background job or a chat session whose personality the operator routes to a sandbox gets its own remote workspace, which hibernates when the work parks and restores inside the next command. No vendor wins on every axis, so the operator picks one (E2B, Modal, Daytona, Vercel Sandbox, AWS AgentCore, Fly Machines) or installs a plugin.

Plan 07 D2 declared the vendor port inside `@ethosagent/execution-sandbox` and said to revisit it if a second, non-wiring caller appeared. Plugin providers are that caller. Without a contract a third party can only ship a whole `ExecutionBackend` and re-implement six security-relevant pieces per vendor.

The change touches these parts of ARCHITECTURE.md.

| Part | What the plan touches |
|---|---|
| §II Runtime boundary | The contract sits in `contracts` (`packages/types`). Adapters sit in `extensions`. Composition sits in `wiring`. No layer is added or moved. |
| Law 1, contracts are pure | `sandbox-provider.ts` imports only `./execution`, `./logger` and `./secrets`. `SandboxProviderError` is a class with no imports, like `EthosError`. Enforced by archcheck `l1-contracts-pure`. |
| Law 3, wiring is the only composition root | Providers, ledger, manager and reapers meet only in `packages/wiring` (plan 08 Task 0.11). |
| §IV Extension patterns | New "Sandbox Provider Authoring" bullet. |
| §VI Change governance | Adding a contract type is **Structural**: RFC, unanimous maintainers, validator update in the same PR, migration note. |
| §VII Frozen schemas | `SandboxProvider` joins the roster with a method-count gate of 10 required methods, 4 optional ones and 16 capability fields. |

## Decision

### 1. The port lives in `packages/types/src/sandbox-provider.ts`

Moved into contracts: `SandboxProvider`, `SandboxCapabilities`, `SandboxSpec`, `SandboxHandle`, `ProviderExecOpts`, `HibernateMode`, `EgressPlan`, `SandboxProviderError` with `SandboxProviderErrorCode`, `SandboxProviderFactory`, `SandboxProviderRegistry`.

- **Required methods (10):** `isAvailable`, `create`, `exec`, `hibernate`, `restore`, `destroy`, `status`, `list`, `readFile`, `writeFile`.
- **Optional methods (4), each tied to a capability:** `exposePort` (`ports`), `fork` (`fork`), `touch` (idle backstop), `snapshot` (`snapshot`, O7 seeding).
- **Capability fields (16):** `provider`, `hibernate`, `resumeIdentity`, `snapshotTtlMs`, `snapshot`, `egress`, `egressLive`, `stdin`, `ports`, `fork`, `gpu`, `regions`, `selfHosted`, `maxSessionMs`, `idleBackstop`, `credentialProxy`.
- **Gate.** `packages/types/src/__tests__/sandbox-provider-method-count.test.ts` checks all three lists against the source and against `frozen_schemas.sandbox_provider` in ARCHITECTURE.md §IX.
- **No secret at create.** `SandboxSpec` has no environment or secret field; a secret travels only in one call's `ProviderExecOpts.env`. Pinned by the `SandboxSpec carries no secret` cases in the same test file.

### 2. The plugin API gains `registerSandboxProvider(name, factory)`

- **Rule.** A bare name becomes `<pluginId>/<name>`; a slashed name from another plugin throws. The rule is `qualifyPluginName` in `packages/plugin-sdk/src/register-sandbox-provider.ts`, now shared by every namespaced `register*` method. Pinned by `packages/plugin-sdk/src/__tests__/register-sandbox-provider.test.ts`.
- **Refused paths.** First-party activation (`notSupported` in `packages/wiring/src/activate-first-party.ts`, pinned by `first-party-plugins.test.ts`) and the isolated plugin host (`unsupported` in `extensions/plugin-host/src/child/registries.ts`, pinned by `registration-inventory.test.ts`).
- **Contract major.** The method is additive, so `PLUGIN_CONTRACT_MAJOR` stays 4.

### 3. The posture contract widens, outside §VII

`ExecutionPosture.backend` gains `'sandbox'`, with optional `sandboxProvider`, `sandboxRegion`, `sandboxRefused` and `egress`. `ExecOpts` gains optional `workspaceKey`, derived by the pure `deriveWorkspaceKey`; `workloadKindOf` maps a key to its workload. None is a frozen schema ("Additive contract", `packages/types/src/execution.ts`). Nothing produces a `sandbox` posture until the resolver's sandbox arm lands (plan 08 Task 0.11).

### 4. The "Sandbox Provider Authoring" pattern

A provider is a thin adapter: it maps the ten methods onto one vendor SDK and declares its capabilities honestly. Policy stays in `@ethosagent/execution-sandbox`. Conformance is the contract kit `runSandboxProviderConformance`, which lands in plan 08 Task 0.9; it does not exist yet.

### 5. Wave 4: an optional credential-proxy method (Substantive, PENDING MAINTAINER APPROVAL)

`SandboxProvider` gains an optional fifth method, `bindCredentialProxy?(h, egress, rules)`, and a companion type `CredentialProxyRule { name, hosts, header, value }`. Injection is provider-native only: the provider's egress proxy adds the header outside the box, and Ethos runs no proxy. A proxied binding on a provider that cannot proxy fails closed with `sandboxRefused.reason: 'credential-proxy-unsupported'`; it is never put in the env instead. The method is optional, so `PLUGIN_CONTRACT_MAJOR` stays 4. RFC: [sandbox-credential-proxy-governance](../content/building/explanation/sandbox-credential-proxy-governance.md).

## Consequences

**Positive.** A vendor is one adapter. Hibernation policy, the ledger, reapers, egress, secret scrub and pricing stay in one audited package.

**Costs.** A frozen ten-method contract is harder to change: a new required method is Substantive plus a plugin-contract major bump; a new optional method or flag is Substantive.

**Migration: none required.** No existing module becomes non-compliant: nothing implements or consumes `SandboxProvider` today.

**Known limits.** Only `SandboxLifecycleManager` should call lifecycle methods, but its enforcer (`single-owner.test.ts`, plan 08 Task 0.7) does not exist yet. Plugin providers have no trusted-plugin gate until Wave 3 (S14); until then no wiring hands a plugin a registry. A provider's isolation is the provider's, not Ethos's.

## Approvals

| Approval | Approver | State |
|---|---|---|
| RFC [sandbox-provider-governance](../content/building/explanation/sandbox-provider-governance.md) (Structural amendment) | Maintainer (Mitesh) | APPROVED 2026-11-29 |
| §VII roster row and §IX `frozen_schemas.sandbox_provider` | Maintainer | Review pending (plan 08 Task 0.2) |
| `registerSandboxProvider` is additive (major stays 4) | Plugin platform maintainers | Sign-off pending (plan 08 Task 0.3) |
| Wave 3 Substantive amendment: plugin-declared settings and pricing (RFC section "Amendment: plugin-declared settings and pricing") | Maintainer | PENDING MAINTAINER APPROVAL |
| Wave 4 Substantive amendment: `bindCredentialProxy?`, `CredentialProxyRule`, reason `credential-proxy-unsupported` (RFC [sandbox-credential-proxy-governance](../content/building/explanation/sandbox-credential-proxy-governance.md)) | Maintainer | PENDING MAINTAINER APPROVAL |
