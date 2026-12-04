---
title: "Why does the sandbox provider contract gain a credential proxy?"
description: "RFC for the Substantive amendment adding the optional bindCredentialProxy method and CredentialProxyRule to SandboxProvider."
kind: explanation
audience: developer
slug: sandbox-credential-proxy-governance
updated: 2026-11-30
---

## Context

A bound `execution.sandbox.env.<NAME>` secret reaches each command's env. A command can then write it into a file, and a filesystem snapshot keeps that file. E2B and Vercel can inject a header in their own egress proxy, outside the box, so the secret never enters it. Using that needs a new port method. A new optional method on the frozen `sandbox_provider` schema is a Substantive amendment (ARCHITECTURE.md §VI, `optional_method_addition: substantive`).

## Discussion

### Amendment: credential proxy port (Substantive, PENDING MAINTAINER APPROVAL)

**What.** In `packages/types/src/sandbox-provider.ts`:

- an optional fifth method, `bindCredentialProxy?(h, egress, rules)`. It replaces the box's whole rule set (`[]` clears it), never widens `egress`, is idempotent, and throws `SandboxProviderError('unsupported')` when it cannot;
- a companion type, `CredentialProxyRule { name, hosts, header, value }`;
- the `credentialProxy` capability doc comment: it now requires the method.

`ExecutionPosture.sandboxRefused.reason` gains `credential-proxy-unsupported` (packages/types/src/execution.ts, packages/web-contracts personalities route). All of it is additive, so `PLUGIN_CONTRACT_MAJOR` stays 4.

**Why provider-native only.** No shipped provider has an inbound tunnel, and the host is often a laptop that sleeps. A host-side proxy would need a per-box token (itself a credential in the box) and either an Ethos CA in every box or plain HTTP. So Ethos hands the provider the rule set and runs no proxy. A provider without native support keeps `credentialProxy: false`.

**Why the value crosses the port.** Each vendor API takes the literal value; a resolver indirection would be resolved inside the adapter at once. `egress` is passed because E2B's `updateNetwork` and Vercel's `update` replace the whole network config.

### Invariants and their enforcers

| Invariant | Enforced by | Pinned by |
|---|---|---|
| Rules bind after create and restore; a failed bind after create destroys the box; after restore it throws, so no command runs unbound | `withCredentialProxy` (extensions/execution-sandbox/src/credential-proxy.ts) | `__tests__/credential-proxy.test.ts` |
| A proxy never widens egress: a host the plan does not allow is refused before create | `proxyHostsAllowed` (same file) | `__tests__/credential-proxy.test.ts` |
| The effective flag needs the claim and the method | `credentialProxySupported` (same file) | `__tests__/credential-proxy.test.ts` |
| A proxied name never enters the exec env, stays in the output scrub and does not flip `secret_epoch` | `SandboxBackendOptions.proxied` (extensions/execution-sandbox/src/backend.ts) | `__tests__/backend.test.ts` ("proxied bindings") |
| A provider proves the value stays out of the box's env and files and reaches only its host | kit case `proxy-secret-never-inside` (extensions/execution-sandbox/src/conformance-proxy.ts) | negative controls in `__tests__/conformance-negative.test.ts` |
| A provider that cannot proxy refuses; no env fallback | `sandboxRefusal` (packages/wiring/src/resolve-execution-posture.ts), reason `credential-proxy-unsupported` | packages/wiring/src/__tests__/sandbox-credential-proxy.test.ts |
| A bad config value refuses the binding instead of dropping it back to env | `resolveSandboxProxy` (packages/config/src/builders/sandbox-proxy.ts) | `__tests__/config-sandbox-proxy.test.ts` |
| Settings cannot enable a binding the selected provider cannot proxy | `setSandboxProxy` (apps/web-api/src/services/config/sandbox.ts) | `__tests__/services/config-sandbox-proxy.service.test.ts` |

**Gate.** `packages/types/src/__tests__/sandbox-provider-method-count.test.ts` now expects five optional methods and pins `CredentialProxyRule`'s four fields against ARCHITECTURE.md `frozen_schemas.sandbox_provider.credential_proxy_rule_fields`.

**Migration: none required.** The method is optional. A provider without it keeps working; only a proxied binding on it is refused.

## Trade-offs

**The provider sees the value.** That is the cost of native injection. E2B returns header values in `getInfo`, so the adapter never logs or returns network info.

**The probe does not test the claim.** A plugin that over-claims is caught only by the kit case, not at startup.

**Not live-verified.** E2B and Vercel declare the flag behind `E2B_LIVE_VERIFIED=false` and `VERCEL_LIVE_VERIFIED=false`. Modal (experimental API), Daytona (a different secret model), AgentCore and Fly Machines (no outbound injection) stay `false`.

## See also

- [Why is a sandbox provider a new contract type?](sandbox-provider-governance.md): the Structural amendment this extends.
- [config.yaml: sandbox credential proxy keys](../../using/reference/config-yaml/sandbox-proxy.md): the operator keys.
