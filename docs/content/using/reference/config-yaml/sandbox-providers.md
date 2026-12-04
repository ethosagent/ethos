---
title: "config.yaml: sandbox provider keys"
description: "config.yaml execution.sandbox.providers.<name>.* keys for the six sandbox providers, with defaults, capabilities and egress outcomes."
kind: reference
audience: user
updated: 2026-11-30
---

## Synopsis {#synopsis}

Per-provider keys under `execution.sandbox.providers.<name>.<field>`, the capabilities each adapter declares, and what each does with an egress plan. Part of the [config.yaml sandbox keys](sandbox.md). The how-to is [Choose a sandbox provider](../../how-to/sandbox-providers.md).

Source of truth: `SANDBOX_PROVIDER_FIELDS` in [packages/config/src/builders/sandbox.ts](https://github.com/ethosagent/ethos/blob/main/packages/config/src/builders/sandbox.ts). A key not in that table is reported as having no effect. A value outside its kind, enum or range is refused (`sandboxProviderFieldError`, pinned by `packages/config/src/__tests__/config-sandbox-provider-kinds.test.ts`). Every provider key applies after a gateway restart.

## Credentials {#credentials}

A credential key is vaulted at `execution/<provider>/<snake_field>` (`secretRefForConfigKey`, [packages/config/src/secrets.ts](https://github.com/ethosagent/ethos/blob/main/packages/config/src/secrets.ts)). Settings, Execution, sandbox writes it to the vault, shows only a redacted preview, and never sends it back. config.yaml holds the `${secrets:…}` reference only.

| Provider | Key | Vault entry |
|---|---|---|
| e2b | `apiKey` | `execution/e2b/api_key` |
| modal | `tokenId`, `tokenSecret` | `execution/modal/token_id`, `execution/modal/token_secret` |
| daytona | `apiKey` | `execution/daytona/api_key` |
| vercel | `token` | `execution/vercel/token` |
| agentcore | `accessKeyId`, `secretAccessKey`, `sessionToken` (optional) | `execution/agentcore/access_key_id`, `…/secret_access_key`, `…/session_token` |
| fly-machines | `apiToken` | `execution/fly-machines/api_token` |

## Keys {#keys}

Every key below is `execution.sandbox.providers.<name>.<field>`. "Unset" means the adapter picks its own value.

### modal {#modal}

| Field | Kind | Default | Description |
|---|---|---|---|
| `app` | text | `ethos-sandbox` | The Modal app boxes are created under. |
| `environment` | text | unset | The Modal environment. |
| `template` | template | unset | A registry image. Unset starts `debian:bookworm-slim` with the seed tools. |
| `snapshotTtlHours` | number, 1 to 8760 | `720` | Hours a filesystem snapshot lives on Modal. |
| `snapshotOnExecEnd` | boolean | `true` | Snapshot the filesystem after every command ends, so a box that Modal's idle backstop terminates restores from its last command. Costs one snapshot per command (image storage until `snapshotTtlHours`) and a short delay. `false` snapshots only on hibernate. Applies at gateway restart. Off means files written since the last hibernate are lost if Modal terminates the box. Enforced by `checkpointOnExecEnd` in `composeSandbox` (`packages/wiring/src/compose-sandbox.ts`), `ExecEndCheckpoints` (`extensions/execution-sandbox/src/checkpoint.ts`); pinned by `packages/wiring/src/__tests__/sandbox-checkpoint-wiring.test.ts`. A plugin provider checkpoints only when its own field of this name is set. |
| `gpu` | text | unset | A GPU spec such as `T4` or `A100:2`. |

### daytona {#daytona}

| Field | Kind | Default | Description |
|---|---|---|---|
| `target` | enum `us`, `eu` | unset | Region. The values are unverified: no `.d.ts` lists them. |
| `hibernate` | enum `filesystem`, `memory` | `filesystem` | `memory` pauses the box only when it reports a `linux-vm` class; otherwise it stops and reports a filesystem hibernate. |

There is no archive key. Daytona moves a stopped box to cold storage after `execution.sandbox.retainHours` (`autoArchiveInterval`, rounded up to minutes, at most 30 days); with no retention Daytona's own 7 days apply (`createOptsFor`, `extensions/execution-daytona/src/map.ts`; `__tests__/archive.test.ts`). Storage while stopped or archived is billed by Daytona at about $0.026 per 10 GiB-day and is reported as unpriced, not counted (`ComputeRate.unpricedWhileHibernated`, `packages/pricing/src/compute.ts`).

### vercel {#vercel}

| Field | Kind | Default | Description |
|---|---|---|---|
| `teamId`, `projectId` | text | unset | Required with the token: the SDK takes all three or none. |
| `plan` | enum `hobby`, `pro` | `hobby` | Sets the session ceiling the adapter declares: 45 min on hobby, 24 h on pro. |
| `image` | template | unset | The sandbox image. |

### agentcore {#agentcore}

| Field | Kind | Default | Description |
|---|---|---|---|
| `agentcore.region` | text | unset | AWS region. |
| `codeInterpreterId` | text | `aws.codeinterpreter.v1` | The interpreter sessions start in. |
| `networkMode` | enum `SANDBOX`, `PUBLIC`, `VPC` | `SANDBOX` | Must match the interpreter's real mode. |
| `workspaceMount` | text | unset | `<efs\|s3files>\|<fileSystemArn>\|<accessPointArn>\|/workspace`. With it a hibernate keeps files on the mount. |
| `acceptUnfilteredEgress` | boolean | `false` | Run on a PUBLIC or VPC interpreter although egress is not enforced. |

### fly-machines {#fly-machines}

| Field | Kind | Default | Description |
|---|---|---|---|
| `app` | text | unset | Required: the Fly app machines and volumes are created in. |
| `fly-machines.region` | text | unset | Region when `execution.sandbox.region` is unset. |
| `volumeSizeGb` | integer, 1 to 500 | `5` | The volume mounted at `/workspace`. Billed while stopped. |
| `image` | template | `docker.io/library/ubuntu:24.04` | The machine image. |
| `acceptUnfilteredEgress` | boolean | `false` | Run although Fly filters no egress. |

## Capabilities {#capabilities}

What each adapter declares (`<name>Capabilities` in `extensions/execution-<name>/src/map.ts`). A hibernate that keeps only the disk is `filesystem`.

| Provider | hibernate | resume id | egress | live egress change | stdin | gpu | session ceiling |
|---|---|---|---|---|---|---|---|
| modal | filesystem | new | cidr+domain | no | yes | yes | 24 h |
| daytona | filesystem, or memory by opt-in | same | cidr | no | no | no | none |
| vercel | filesystem | same | cidr+domain | declared (`egressLive: true`) | yes | no | plan: 45 min or 24 h |
| agentcore | filesystem with a mount, else none | new with a mount, else same | onoff on SANDBOX, none on PUBLIC and VPC | no | no | no | 8 h |
| fly-machines | memory (suspend) | same | none | no | yes | no | none |

## Egress outcomes {#egress}

A provider never runs a plan it cannot enforce, the cloud metadata deny floor included, unless the operator opted in. Running narrower than asked, such as block-all, counts as enforced. Each row is pinned by `extensions/execution-<name>/src/__tests__/egress-matrix.test.ts`.

| Provider | Runs | Refused |
|---|---|---|
| e2b | silent and block; hosts, CIDRs and both together; a hostname deny runs blocked, `honoured: false` | a CIDR deny under an allowlist (`unsupported`) |
| modal | silent and block; hosts; CIDRs; `open` as an IPv4 allowlist minus the metadata floor and any IPv4 deny (IPv6 stays blocked); a hostname deny runs blocked, `honoured: false` | a CIDR deny under an allowlist; hosts and CIDRs together |
| daytona | silent and block; CIDRs, with any CIDR deny subtracted; `open` is IPv4 minus the floor; a hostname deny runs blocked, `honoured: false` | a hostname allowlist; an IPv6 entry (never narrowed to block-all) |
| vercel | every plan; the floor is always in `subnets.deny`; a CIDR deny under an allowlist is `subnets.deny` | nothing (a hostname deny runs blocked, `honoured: false`) |
| agentcore, SANDBOX | every plan; `open` runs as no network | nothing |
| agentcore, PUBLIC or VPC | every plan, only with `acceptUnfilteredEgress: true` (a warning is logged) | every plan without it (`checkEgress`, `extensions/execution-agentcore/src/map.ts`) |
| fly-machines | every plan, only with `acceptUnfilteredEgress: true` (a warning is logged) | every plan, block included, without it (`assertEgress`, `extensions/execution-fly-machines/src/map.ts`) |

A hostname deny agrees with the plan in both directions: under an allowlist it is dropped when redundant, otherwise the plan runs blocked and says why (`egressPlan`, `extensions/execution-sandbox/src/egress.ts`; the `egressDeny` capability is `cidr` on e2b, modal, daytona and vercel). The refusals are `SandboxProviderError('unsupported')` from each adapter's `map.ts`, rule E1. A refusal shows in the tool result and never runs a wider plan. E2B and Daytona re-apply the spec's egress on restore (`extensions/execution-e2b/src/__tests__/restore-egress.test.ts`).

The IPv4 subtraction behind Modal and Daytona `open` is `subtractV4` and `v4RangeToCidrs` in [extensions/execution-sandbox/src/cidr.ts](https://github.com/ethosagent/ethos/blob/main/extensions/execution-sandbox/src/cidr.ts), pinned by `extensions/execution-sandbox/src/__tests__/cidr.test.ts`.

## Where the state shows {#visibility}

| Surface | What it shows |
|---|---|
| Settings, Execution, sandbox | A provider section per adapter; a warning when its declared egress is `none`; a "not live-verified" tag; the unfiltered-egress switch, off by default, with a warning while on. Pinned by `apps/web/src/pages/settings/__tests__/sandbox-wave2-settings.test.ts`. |
| Sandboxes page | The provider cell reads "egress: not enforced" or "not live-verified". |
| `ethos doctor`, `sandboxes.health` | The same notes (`providerHealthNotes`, `packages/wiring/src/sandbox-admin.ts`). |

## See also {#see-also}

- [config.yaml: cloud sandbox keys](sandbox.md): the policy keys every provider shares.
- [Choose a sandbox provider](../../how-to/sandbox-providers.md): setup, limits and live checks per provider.
- [Run goals in a cloud sandbox](../../how-to/sandboxes.md): the flow and the guarantees.
