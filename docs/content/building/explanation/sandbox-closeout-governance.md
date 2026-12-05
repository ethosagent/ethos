---
title: "Why does the sandbox provider contract gain snapshot deletion, a deny flag and an archive hint?"
description: "RFC for the closeout Substantive amendment: optional deleteSnapshot, the optional egressDeny capability field and the optional SandboxSpec.archiveAfterMs."
kind: explanation
audience: developer
slug: sandbox-closeout-governance
updated: 2026-11-30
---

## Context

A sandbox that hibernates leaves things behind on the vendor, and an egress policy that reads "allowed" can quietly be wider than the operator asked. Three gaps remain in the frozen `sandbox_provider` contract after the provider and credential-proxy amendments:

- Snapshots pile up. E2B keeps a snapshot until it is deleted, and Ethos has no way to delete one.
- No first-party provider can deny a hostname, yet the egress plan reported a hostname deny as honoured on every `cidr+domain` provider.
- Daytona moves a stopped box to cold storage after a fixed 7 days, whatever retention the operator set.

Each fix is a new optional member on a frozen schema. ARCHITECTURE.md §VI classes that as a **Substantive** amendment (`optional_method_addition: substantive`): a validator update in the same PR and a migration note. The plan behind it is `plan/phases/sandbox-closeout.md` (tasks T1, T5, T6).

## Discussion

### Amendment: closeout additions to the Sandbox provider contract (Substantive, PENDING MAINTAINER APPROVAL)

**What.** In `packages/types/src/sandbox-provider.ts`:

1. A sixth optional method on `SandboxProvider`: `deleteSnapshot?(snapshotRef: string): Promise<void>`. It deletes a snapshot made by `snapshot()` or `hibernate()`. It is idempotent: an unknown or already-deleted ref resolves. It is offered only with `capabilities.snapshot`.
2. The first optional field on `SandboxCapabilities`: `egressDeny?: 'none' | 'cidr' | 'domain' | 'cidr+domain'`. It says what a provider can **deny**, as `egress` says what it can allow. When absent, it reads as `egress`, which is exactly today's behaviour, so no plugin provider changes.
3. An optional companion field `SandboxSpec.archiveAfterMs?: number`. A provider with a colder storage tier may move a stopped box there after this long. When absent, the provider default applies. `SandboxSpec` is not count-gated; it is listed here for the record.

**Why.**

- (1) Seed snapshots and Modal exec-end checkpoints otherwise accumulate on the provider: E2B snapshots persist until deleted. The orphan reaper and the lifecycle manager need one way to delete them.
- (2) No first-party provider can deny hostnames (E2B d.ts:3198 "Domain names are not supported for deny rules"; Modal, Vercel and Daytona have CIDR-only or no deny lists). With the flag, `egressPlan` downgrades honestly (block, `honoured: false`) before a box exists.
- (3) Daytona's `autoArchiveInterval` can follow the operator's retention (`execution.sandbox.retainHours`) instead of Daytona's fixed 7-day default.

**Changes to ARCHITECTURE.md.** §IX `frozen_schemas.sandbox_provider`:

- `optional_methods` gains `deleteSnapshot`;
- a new list `optional_capability_fields: [egressDeny]`;
- `frozen_method_count` (10) and `frozen_capability_fields` (16) are unchanged.

The §VII roster row is unchanged.

**Validator update (same PR).** `packages/types/src/__tests__/sandbox-provider-method-count.test.ts`:

- expects six optional methods;
- expects sixteen required capability fields plus one optional one (`egressDeny`, appended last);
- cross-checks `optional_capability_fields` against the manifest;
- expects `SandboxSpec['archiveAfterMs']` to be `number | undefined` and `SandboxSpec` to still carry no `env`.

**Plugin contract.** All three additions are optional, so `PLUGIN_CONTRACT_MAJOR` stays 4.

**Migration note.** No module becomes non-compliant. An absent `egressDeny` keeps the current `egressPlan` reading. An absent `deleteSnapshot` keeps today's behaviour: snapshots expire by `snapshotTtlMs`.

**Approval.** PENDING MAINTAINER APPROVAL.

### One rule for unrepresentable egress

`egressPlan` (`extensions/execution-sandbox/src/egress.ts`) is the only place an egress plan is downgraded. Every downgrade is `mode: 'block'`, `honoured: false`, with a `reason`, shown in the posture and Settings before any command runs. It decides from the capability flags only: `egress`, and `egressDeny`.

An adapter that receives a plan it cannot represent exactly throws `SandboxProviderError('unsupported', false, ...)` naming the entry and the provider, before a box exists. It never runs a plan wider than asked and never narrows silently. The one operator override is `acceptUnfilteredEgress`, which applies only to `egress: 'none'` and is enforced by the egress guard in `extensions/execution-sandbox`.

Under an allowlist, a hostname deny is redundant and is dropped from the plan (still `honoured: true`) when the allowlist has no CIDR entries and no allow host overlaps it in either direction (decision b′). Every other deny, each CIDR deny included, needs deny-side support or the plan runs blocked. Pinned by `extensions/execution-sandbox/src/__tests__/egress.test.ts` ("egressPlan: egressDeny").

Common unrepresentable shapes go into flags, so they downgrade at plan time. The rare residuals become explicit refusals, because the plan passes `egressPlan` as honoured and only the adapter knows it cannot send it:

- **Daytona** refuses IPv6 entries and hostname allowlists instead of narrowing them to block-all.
- **E2B** refuses any CIDR deny under an allowlist (allow `github.com` with deny `10.0.0.0/8`; allow `10.1.0.0/16` with deny `10.1.2.0/24`).
- **Modal** refuses the same, and also refuses a mixed hosts-plus-CIDRs allowlist.

Each refusal is `SandboxProviderError('unsupported')`, so it fails closed before a box exists. The enforcers are the egress mappers in `extensions/execution-e2b/src/map.ts`, `extensions/execution-modal/src/map.ts` and `extensions/execution-daytona/src/map.ts`, each pinned by its `__tests__/map.test.ts`. Hostname denies agree with (b′) in both directions: the plan drops a redundant one, or runs blocked with `honoured: false`, and the adapter never sees one it cannot send. Vercel (`subnets.deny`) and Daytona (CIDR subtraction) carry a CIDR deny under an allowlist, so they refuse nothing here.

### Invariants and their enforcers

| Invariant | Enforced by | Pinned by |
|---|---|---|
| The contract's optional members are exactly the six methods and `egressDeny` | `sandbox-provider.ts` against ARCHITECTURE.md §IX | `packages/types/src/__tests__/sandbox-provider-method-count.test.ts` |
| `SandboxSpec` carries no secret field, with or without `archiveAfterMs` | the `SandboxSpec` type | the `SandboxSpec carries no secret` cases in the same test |
| An unknown seed snapshot is forgotten without a provider call when `deleteSnapshot` is absent | `SandboxLifecycleManager.forgetSeedSnapshot` (`extensions/execution-sandbox/src/manager.ts`) | `extensions/execution-sandbox/src/__tests__/orphan-reaper.test.ts` ("a provider without deleteSnapshot still forgets the row, with no throw") |
| A hostname deny on a provider that cannot deny hostnames runs blocked, `honoured: false` | `egressPlan` / `denyShortfall` (`extensions/execution-sandbox/src/egress.ts`) | `extensions/execution-sandbox/src/__tests__/egress.test.ts` ("egressPlan: egressDeny") |
| A probe downgrade of `egress` narrows `egressDeny` with it; `egressDeny` is never wider than the effective `egress` | `effectiveCapabilities` / `clampEgressDeny` (`extensions/execution-sandbox/src/probe.ts`) | `extensions/execution-sandbox/src/__tests__/probe.test.ts` ("egressDeny clamp") |

Every row is enforced now. Plan T6 landed: `extensions/execution-sandbox/src/__tests__/forward-optional.test.ts` pins that `deleteSnapshot` survives every provider wrapper (raw, `providerView`, `withEgressGuard`, `withCredentialProxy`), and `__tests__/checkpoint.test.ts` pins the exec-end checkpoint.

## Trade-offs

**Snapshot deletion is best effort.** A snapshot orphaned by a crash between create and delete expires by `snapshotTtlMs`, or stays until the vendor's own limit. No enforcer removes it sooner.

**Checkpoint limitations.** Nothing removes these sooner than the provider's snapshot ttl:

- A restore racing an in-flight checkpoint restores from the previous ref.
- A lost row's checkpoint image, after a reset, leaks until the provider ttl.
- A crash between the snapshot and the ledger write leaks the image until its ttl.

A checkpoint that lands after its box was lost or recreated is dropped, not recorded (`extensions/execution-sandbox/src/checkpoint.ts`, `ExecEndCheckpoints.take`; `__tests__/checkpoint.test.ts`).

**A flag, not a probe.** `egressDeny` is declared by the adapter. The startup probe clamps it to the effective `egress` (`effectiveCapabilities`, `probe.ts`), so a plugin cannot claim to deny more than it can allow. A claim that is within `egress` but still untrue (a provider that says `cidr` and ignores deny rules) is caught only by the conformance kit, not at startup.

**Rejected: always throw on an unrepresentable plan.** It would refuse workspaces that run fine with no network, and it changes the settled behaviour that a hostname allowlist on a CIDR-only provider runs blocked.

**Rejected: let adapters narrow.** It is invisible to the posture, which would keep saying the plan was honoured.

## See also

- [Why is a sandbox provider a new contract type?](sandbox-provider-governance.md): the Structural amendment this extends.
- [Why does the sandbox provider contract gain a credential proxy?](sandbox-credential-proxy-governance.md): the previous Substantive amendment.
- [ADR 0013](https://github.com/ethosagent/ethos/blob/main/docs/decisions/0013-sandbox-provider-contract.md): the decision record and approvals table.
