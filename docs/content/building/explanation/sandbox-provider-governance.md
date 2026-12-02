---
title: "Why is a sandbox provider a new contract type?"
description: "RFC for the Structural amendment adding SandboxProvider: a frozen ten-method contract that cloud sandbox adapters and plugins implement."
kind: explanation
audience: developer
slug: sandbox-provider-governance
updated: 2026-11-30
---

## Context

An agent working on a long goal needs a machine that outlives a restart, a
laptop sleep or a resume. A cloud sandbox gives it one: a remote workspace
that hibernates when the work parks and comes back with its files. No vendor
wins on every axis. E2B keeps memory across a pause, Daytona pins a region,
Modal has GPUs and domain egress, Vercel resumes a named sandbox, AWS AgentCore
restores into a new session, and Fly Machines suspend in place. Operators need to choose, and a
third party needs a way to add the vendor Ethos does not ship.

Today a third party can only ship a whole execution backend through
`registerExecutionBackend` (`packages/plugin-sdk/src/index.ts`). That means
re-implementing hibernation policy, the lease-fenced ledger, the reapers, the
egress mapping, per-exec secrets and their scrub, and compute pricing: six
security-relevant pieces, rebuilt per vendor.

This page is the RFC for a contract that makes a vendor one thin adapter
instead. ARCHITECTURE.md §VI classifies "adding a new contract type" as a
**Structural** amendment: unanimous maintainer agreement, an RFC, a validator
update in the same PR, and a migration note. The plan behind it is
`plan/completed/08-sandbox-providers.md` (decisions S2 and S3, Task 0.1).

**Status: approved by the maintainer 2026-11-29** (plan 08, decision N1).
The decision record is
[ADR 0013](https://github.com/ethosagent/ethos/blob/main/docs/decisions/0013-sandbox-provider-contract.md).

## Discussion

### What the amendment adds

A new contract type, `SandboxProvider`, in
`packages/types/src/sandbox-provider.ts`, with its companions
`SandboxCapabilities`, `SandboxSpec`, `SandboxHandle`, `ProviderExecOpts`,
`HibernateMode`, `EgressPlan`, `SandboxProviderError`,
`SandboxProviderFactory` and `SandboxProviderRegistry`. Like every contract
module it imports only sibling files in `packages/types`.

```ts
// excerpt — packages/types/src/sandbox-provider.ts
export interface SandboxProvider {
  readonly capabilities: SandboxCapabilities;
  isAvailable(): Promise<boolean>;
  create(spec: SandboxSpec, signal?: AbortSignal): Promise<SandboxHandle>;
  exec(h: SandboxHandle, cmd: string, o: ProviderExecOpts): AsyncIterable<ExecChunk>;
  // hibernate, restore, destroy, status, list, readFile, writeFile
  // optional: exposePort?, fork?, touch?, snapshot?
}
```

Ten methods are required. Four are optional, and each is tied to a
capability flag: `exposePort` to `ports`, `fork` to `fork`, `touch` to the
idle backstop, `snapshot` to `snapshot`. `SandboxCapabilities` has sixteen
fields, all data the lifecycle manager reads before it acts.

The [plugin](../../getting-started/glossary.md#plugin) (a package that adds
tools, providers or hooks to Ethos at load time) API gains
`registerSandboxProvider(name, factory)`. It qualifies a bare name to
`<pluginId>/<name>` and refuses a slashed name from another plugin, exactly
as `registerExecutionBackend` does. Both now share `qualifyPluginName`
(`packages/plugin-sdk/src/register-sandbox-provider.ts`), pinned by
`packages/plugin-sdk/src/__tests__/register-sandbox-provider.test.ts`.

The amendment changes ARCHITECTURE.md in three places:

| Section | Change |
|---|---|
| §IV | A "Sandbox Provider Authoring" pattern: a thin adapter implementing `SandboxProvider`, conformance via `runSandboxProviderConformance` (ADR 0013). |
| §VII | A roster row "Sandbox provider contract", owned by any two repository maintainers together with the plugin platform maintainers, bumped by adding, removing or renaming a method on `SandboxProvider` or a field on `SandboxCapabilities`, gated by `sandbox-provider-method-count`. |
| §IX | `frozen_schemas.sandbox_provider`: `frozen_method_count: 10`, the ten required names, `optional_methods` (four), `frozen_capability_fields` (sixteen), `optional_method_addition: substantive`, `required_method_addition: substantive_plus_plugin_contract_major`. |

### The validator update

`packages/types/src/__tests__/sandbox-provider-method-count.test.ts` lands
in the same change as the type. It scans the interface bodies in the source,
asserts the ten required methods, the six optional ones and the sixteen
capability fields, and cross-checks all three lists against the §IX entry. A
method added to the source without the manifest, or the other way round,
fails on both halves.

No change to `architecture.config.ts` is needed. The module matches the
existing `packages/types/src/**` glob of rule `l1-contracts-pure`, whose
`mayImport` list is empty, and it imports only `./execution`, `./logger` and
`./secrets`.

### Why promote the port out of the extension

Plan 07 (D2) kept the vendor port inside `@ethosagent/execution-sandbox` and
named its own revisit condition: "if a second, non-wiring caller appears".
Plugin providers are that caller. A port a plugin implements is a contract a
plugin depends on, and a contract belongs in `packages/types`, where the layer
table lets every extension import it.

The rejected alternative was to keep the port consumer-declared and make
plugins take `@ethosagent/execution-sandbox` as a peer dependency. Plugins
would then couple to an extension's version, and nothing would steer an author
away from shipping a whole backend instead.

### Invariants the contract carries

| Invariant | Enforcer |
|---|---|
| No secret reaches a provider at create time. | `SandboxSpec` has no environment or secret field (`packages/types/src/sandbox-provider.ts`); pinned by the `SandboxSpec carries no secret` cases in `sandbox-provider-method-count.test.ts`. A secret travels only in one call's `ProviderExecOpts.env`. |
| The surface cannot grow unreviewed. | `sandbox-provider-method-count.test.ts` against the §IX entry. |
| New flags and methods are optional. | The bump rule in §IX (`optional_method_addition: substantive`; a required one is `substantive_plus_plugin_contract_major`). Review enforces it; no test can. |
| Only `SandboxLifecycleManager` calls lifecycle methods. | Planned: `extensions/execution-sandbox/src/__tests__/single-owner.test.ts` (plan 08 Task 0.7). It does not exist yet, so until then this is a design rule, not a guarantee. |
| A plugin in an isolated host cannot register a provider. | `sandboxProviders: unsupported('registerSandboxProvider')` in `extensions/plugin-host/src/child/registries.ts`; pinned by `registration-inventory.test.ts`. |
| A first-party activation cannot register one. | `registerSandboxProvider: notSupported(...)` in `packages/wiring/src/activate-first-party.ts`; pinned by `first-party-plugins.test.ts`. |

### The plugin contract

The new API method is additive, so `PLUGIN_CONTRACT_MAJOR` stays 4
(`packages/plugin-contract/src/version.ts`: "Non-breaking additions (new
optional field, additive method on PluginApi) stay on the same major"). Isolated (`plugins.isolation: host`) plugins cannot
register a provider in v1, because a provider receives per-exec secret values
and returns a live stream, neither of which crosses the host boundary.

### What this does not cover

A provider's isolation is the provider's, not Ethos's. The contract decides
what Ethos asks of a box and what it refuses to send; it cannot make a
vendor's containment stronger than it is.

Plugin providers are gated by a trusted-plugin allowlist. Wiring hands
plugins the registry (`packages/wiring/src/load-plugins.ts`), and
`guardedSandboxProviderRegistry` (`packages/wiring/src/sandbox-trust-gate.ts`)
refuses an untrusted plugin's provider with `sandboxRefused.reason:
'untrusted-plugin'` until the operator lists it in
`execution.sandbox.trustedPlugins`. The gate is pinned by
`packages/wiring/src/__tests__/sandbox-trust-gate.test.ts`. The id in that list
is the plugin's canonical id (`canonicalPluginId`, `packages/types/src/plugin-id.ts`),
the same one the provider name carries. Plugin execution backends have the same
kind of gate: `guardedExecutionRegistry` (`packages/wiring/src/execution-trust-gate.ts`)
wraps the registry `buildInfrastructure` exposes and refuses a backend until
`execution.trustedExecutionPlugins` lists its plugin, pinned by
`packages/wiring/src/__tests__/execution-trust-gate.test.ts`. The how-to is
[Add a sandbox provider](../how-to/add-a-sandbox-provider.md).

**Changed in Wave 3.** `egressPlan` (`extensions/execution-sandbox/src/egress.ts`)
now reports an `open` plan on a provider whose egress is `onoff` or `domain` as
`honoured: false` and blocks all egress, because such a provider cannot deny the
cloud metadata floor CIDRs. Pinned by `egress.test.ts` ("row 3b").

### Amendment: plugin-declared settings and pricing (Substantive, PENDING MAINTAINER APPROVAL)

**What.** Four companion types in `packages/types`:
`SandboxProviderSettingField`, `SandboxProviderPricing`,
`SandboxProviderOptions` and `SandboxProviderRegistration`.
`SandboxProviderRegistry.register` gains an optional third argument
`registration?` and an optional `describe?(name)`.
`EthosPluginApi.registerSandboxProvider(name, factory, opts?)` takes the new
options. All of it is additive, so `PLUGIN_CONTRACT_MAJOR` stays 4. No
`SandboxProvider` method and no `SandboxCapabilities` field changes.

**Why.** Plan 08 §08 step 3 (plugin settings) and Task 3.6 (plugin pricing):
Settings needs the fields a plugin reads, and the cost cap needs its rate.

**Gate.** `packages/types/src/__tests__/sandbox-provider-method-count.test.ts`
now also pins the setting field's seven fields and five kinds against
ARCHITECTURE.md `frozen_schemas.sandbox_provider.setting_field_fields` and
`setting_field_kinds`.

**Migration: none required.** No existing module becomes non-compliant:
nothing implements or consumes `SandboxProvider` today.

## Trade-offs

**A Structural amendment costs review time up front.** The cost buys a surface
that cannot grow unreviewed, which matters because every first-party adapter
and every plugin provider is written against it.

**Ten required methods is a wide contract.** A vendor with no pause still
implements `hibernate` and `restore`, and declares `hibernate: 'none'` so the
manager never calls them on a live workspace. The alternative, many small
optional interfaces, would move the capability check from data into type
narrowing at every call site.

**The contract kit is not here yet.** The §IV pattern names
`runSandboxProviderConformance`, which lands in plan 08 Task 0.9. Until then
an adapter has the type and the drift gate, not a behavioural suite.

## See also

- [Why is a decision provider a new contract type?](decision-provider-governance.md) —
  the previous Structural amendment that added a contract to the §VII roster.
- [Why is the world graph a new contract type?](world-graph-governance.md) —
  another method-count-gated contract and its RFC.
- [Why is a personality a governed contract?](personality-governance.md) —
  the worked example of a frozen schema and its drift gate.
