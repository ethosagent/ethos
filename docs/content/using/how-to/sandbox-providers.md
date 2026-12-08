---
title: Choose a sandbox provider
description: Pick and configure the e2b, modal, daytona, vercel, agentcore, fly-machines or docker sandbox provider, see what each refuses on egress, and run its live check.
kind: how-to
audience: user
slug: sandbox-providers
time: 15 min
updated: 2026-11-30
---

Six cloud providers can run a goal's workspace. None has been run against its real vendor yet, and two of them cannot filter network egress at all. This page tells you which keys to set, what each provider refuses by design, and how to run the live check before you trust one. The flow itself is in [Run goals in a cloud sandbox](sandboxes.md).

## Task

Point one [personality](../../getting-started/glossary.md#personality) (a directory of files that decides the agent's tools, memory and model) at a provider and store its credentials.

## Result

`execution.sandbox.provider` names an offered provider, its credential sits in the vault, and `ethos doctor` lists the provider with its warnings.

## Prereqs

- Everything in [Run goals in a cloud sandbox](sandboxes.md#prereqs).
- An account and credentials at the provider.

## 1. Pick a provider (Recommended: the one you already hold credentials for)

No adapter is live-verified, so account access decides. Read the egress column first: a provider that refuses your plan runs nothing.

| Provider | Egress it enforces | Hibernate | Pricing row |
|---|---|---|---|
| `e2b` | see the [e2b notes](sandboxes.md#limits) | filesystem | priced |
| `modal` | CIDR and domain allowlists | filesystem snapshot | priced |
| `daytona` | CIDR allowlist | stop, or pause by opt-in | priced |
| `vercel` | domain allowlist and subnet deny | filesystem snapshot | $0, `unknown` |
| `agentcore` | on or off, and only on a `SANDBOX` interpreter | none, or a mounted file system | $0, `unknown` |
| `fly-machines` | none | suspend | $0, `unknown` |
| `docker` | on or off | stop (files kept, processes lost) | free, runs on your machine |

A `$0, unknown` row means the rate was not read on a vendor page. The cost cap `execution.sandbox.maxCostUsd` then never trips for that provider, and the adapter reports it once per process (`packages/pricing/src/compute.ts`, pinned by `packages/pricing/src/__tests__/compute.test.ts`).

## 2. Store the credential and set the keys

Set the credential in Settings, Execution, sandbox, or from the CLI. Every key and default is in the [provider key reference](../reference/config-yaml/sandbox-providers.md#keys).

```
ethos secrets set execution/modal/token_id <your-token-id>
ethos secrets set execution/modal/token_secret <your-token-secret>
```

```yaml
execution.sandbox.provider: modal
execution.sandbox.providers.modal.tokenId: ${secrets:execution/modal/token_id}
execution.sandbox.providers.modal.tokenSecret: ${secrets:execution/modal/token_secret}
```

Restart the process: provider keys apply when the agent loop is built.

## 3. Read the egress rule

A provider never runs a plan it cannot enforce, the cloud metadata deny floor included, unless you opted in. A plan it runs narrower, such as block-all, counts as enforced. The matrix is in [Egress outcomes](../reference/config-yaml/sandbox-providers.md#egress), pinned by each package's `egress-matrix.test.ts`.

Two providers refuse by default:

- `agentcore` on a `PUBLIC` or `VPC` interpreter refuses every plan (`checkEgress`, `extensions/execution-agentcore/src/map.ts`).
- `fly-machines` refuses every plan, block included (`assertEgress`, `extensions/execution-fly-machines/src/map.ts`).

To run anyway, set `execution.sandbox.providers.<name>.acceptUnfilteredEgress: true`. The box can then reach any address, cloud metadata endpoints included, and the adapter logs a warning when it runs. The Settings switch is off by default and warns while on (`sandbox-wave2-settings.test.ts`).

## Verify

```
ethos doctor
```

```text
  ⚠  modal not live-verified against the real provider
```

The Sandboxes page shows the same notes in the provider cell: "egress: not enforced" and "not live-verified" (`providerHealthNotes`, `packages/wiring/src/sandbox-admin.ts`; pinned by `packages/wiring/src/__tests__/sandbox-builtins.test.ts`).

## Modal {#modal}

- Keys: `tokenId`, `tokenSecret`, `app`, `environment`, `template`, `snapshotTtlHours`, `snapshotOnExecEnd`, `gpu`.
- Hibernate takes a filesystem snapshot and ends the box. A restore starts a new box from the image, so the provider id changes.
- GPU is supported. A box lives at most 24 h (from Modal's docs, not the SDK).
- No deny list exists on Modal. An `open` plan runs as an IPv4 allowlist of about 40 or more CIDRs, with IPv6 blocked.
- A host allowlist and a CIDR allowlist together are refused, and so is a CIDR deny under an allowlist (`unsupported`, `extensions/execution-modal/src/map.ts`, `__tests__/map.test.ts`): Modal cannot carve it out.
- Modal snapshots the filesystem after every command by default (`snapshotOnExecEnd: true`), because its idle backstop terminates a box with no warning. The cost is one snapshot per command and a short delay; set it to `false` to snapshot only on hibernate (`packages/wiring/src/__tests__/sandbox-checkpoint-wiring.test.ts`).
- Unverified: whether the allowlist size is capped, whether the CIDR allowlist also blocks IPv6 and DNS, and whether Modal's default box backend (V2) enforces `blockNetwork`, allowlists and the idle timeout.
- A host `MODAL_SERVER_URL` can still redirect the key: the SDK offers no way to override it.

## Daytona {#daytona}

- Keys: `apiKey`, `target`, `hibernate`.
- The adapter binds the SDK's `.v0` client, because the v2 client cannot stop or archive a Linux box. If Daytona retires v0, the adapter needs a rewrite.
- Hibernate is a stop that keeps the disk. With `hibernate: memory` a box pauses only if it reports class `linux-vm`.
- Output arrives as one chunk after the command ends, and stdin is not supported.
- A stopped box is archived after `retainHours` (at most 30 days); with no retention Daytona's 7-day default applies (`extensions/execution-daytona/src/__tests__/archive.test.ts`).
- Storage while a box is stopped is billed by Daytona (about $0.026 per 10 GiB-day) and is shown as unpriced, not counted.
- A hostname allowlist and an IPv6 entry are refused, not run as block-all (`__tests__/map.test.ts`).
- Unverified: that `us` and `eu` are the real region ids, a cap on the allowlist (an `open` plan is about 47 CIDRs, and a rejection fails closed), `domainAllowList` enforcement, whether `result` includes stderr, and whether a restore with an allowlist lifts a box created blocked.

## Vercel {#vercel}

- Keys: `token`, `teamId`, `projectId`, `plan`, `image`. The token, team and project are needed together.
- A resume gives a new session of the same named sandbox, so the provider id stays the same.
- The session ceiling follows `plan`: 45 min on `hobby`, 24 h on `pro`. These figures come from the plan text, not the SDK.
- The metadata floor is always in `subnets.deny`, which beats any allow.
- Unverified: IPv6 entries in `subnets.deny`, whether a raw-IP connection passes an `open` plan, whether a timeout stop snapshots the disk, and tag-key rules.

## AgentCore {#agentcore}

- Keys: `accessKeyId`, `secretAccessKey`, `sessionToken`, `region`, `codeInterpreterId`, `networkMode`, `workspaceMount`, `acceptUnfilteredEgress`.
- Credentials are passed explicitly, so the host AWS credential chain never applies (pinned by `extensions/execution-agentcore/src/__tests__/client.test.ts`).
- Network mode belongs to the interpreter, not the session. Set `networkMode` to match the interpreter you name.
- Hibernate keeps files only on a mount (`workspaceMount`). Without one, nothing survives.
- Limitation: a mount is one file tree shared by every workspace, so use it single-tenant only. Settings warns.
- Limitation: if the network mode of the managed `aws.*` interpreter cannot be read, the configured `networkMode` is trusted. This is unverified.
- A session has a fixed lifetime of up to 8 h from creation. There is no pause, snapshot or stdin.

## Fly Machines {#fly-machines}

- Keys: `apiToken`, `app`, `region`, `volumeSizeGb`, `image`, `acceptUnfilteredEgress`.
- Not offered. Settings lists it as a disabled option ("needs a live exec check before use"), and its keys stay editable. `config.update` refuses it as `execution.sandbox.provider` or `for.<id>` (`sandboxProviderOfferError`, pinned by `config-sandbox-wave2.service.test.ts`).
- A hand-edited config that names it gets posture `provider-unknown`, because runtimes never register it (`FLY_MACHINES_MANIFEST.offeredInSettings` is false; pinned by `sandbox-builtins.test.ts`).
- It flips only after the Step 4 exec spike in `live.e2e.ts` passes.
- Egress is not filtered (see step 3). GPU is not supported: Fly rejects it.
- Files are emulated over exec, and output arrives whole.
- Unverified: exec timeout behaviour, dotted metadata keys, lease-nonce rules, and whether a resume kept the boot id.

## Docker {#docker}

- Runs boxes on your own Docker daemon (Docker Desktop). No credential and no keys: set `execution.sandbox.provider: docker`, and `execution.sandbox.template` to an image (default `node:24-bookworm`).
- Each box is a container labelled `ethos.sandbox=managed`, with all capabilities dropped, `no-new-privileges`, memory, cpu and pids limits, no docker socket, and no host mount except one: a mission's `workspace.folder`, vetted on the host and mounted read-write at `/workspace/repo` (ADR 0016). Only labelled containers are ever touched.
- Egress is on or off for the life of the box. A block-all plan means no network, so a git seed over the network fails; an allowlist is refused (`unsupported`), not widened. One exception: a mission's docker goal box is open by default (`workspace.network`, ADR 0017), so its installs work. It gets the default bridge network and the cloud metadata address is NOT blocked. Set `workspace.network: none` in the charter on a cloud VM. An egress ceiling (`execution.sandbox.egress.allow` without `*`) or a personality with `safety.network.allow: []` keeps the box closed whatever the charter says. A change takes effect when the box next starts (a running box keeps its network until it stops).
- Hibernate is `docker stop`; a restore is `docker start`. Files stay, processes do not. A box with a mission folder is vetted again before it starts, and the restore is refused when its bind source is not the folder vetted now. A restore is also refused when the box is on the open network but the mission network is now closed; the box is then recreated closed.
- A host path cannot be seeded, and there is no general host mount. The one exception is a mission's `workspace.folder`: only you can set it, it must be a plain folder (no hidden component below your home folder, nothing under `~/Library`, not `~/.ethos`), and each goal start wipes untracked and ignored files in it (`git clean -fdx`, keeping the `.ethos-mission` marker), so edit it between goals only if you accept losing the edits.
- Not live-verified. See `extensions/execution-docker-box/README.md`; the daemon test is `provider.docker.test.ts`, which skips when Docker is stopped.

## Run the live check {#live}

Each package has a `test:live` script. It costs real money, never runs in `pnpm test`, and skips itself unless its variables are set. The badge flips only when a maintainer sets `<NAME>_LIVE_VERIFIED` after a run.

| Provider | Run |
|---|---|
| modal | `ETHOS_LIVE_SANDBOX=modal MODAL_TOKEN_ID=… MODAL_TOKEN_SECRET=… pnpm --filter @ethosagent/execution-modal test:live` |
| daytona | `ETHOS_LIVE_SANDBOX=daytona DAYTONA_API_KEY=… pnpm --filter @ethosagent/execution-daytona test:live` |
| vercel | `ETHOS_LIVE_SANDBOX=vercel VERCEL_TOKEN=… VERCEL_TEAM_ID=… VERCEL_PROJECT_ID=… pnpm --filter @ethosagent/execution-vercel test:live` |
| agentcore | `ETHOS_LIVE_SANDBOX=agentcore ETHOS_LIVE_AGENTCORE_REGION=… ETHOS_LIVE_AGENTCORE_ACCESS_KEY_ID=… ETHOS_LIVE_AGENTCORE_SECRET_ACCESS_KEY=… pnpm --filter @ethosagent/execution-agentcore test:live` |
| fly-machines | `ETHOS_LIVE_SANDBOX=fly-machines FLY_API_TOKEN=… ETHOS_LIVE_FLY_APP=… pnpm --filter @ethosagent/execution-fly-machines test:live` |

Each package's `vitest.live.config.ts` runs only `src/__tests__/live.e2e.ts`; the Fly suite sets `acceptUnfilteredEgress: true` itself, because Fly enforces no egress.

## See also

- [Provider key reference](../reference/config-yaml/sandbox-providers.md): every key, default and egress outcome.
- [Run goals in a cloud sandbox](sandboxes.md): the flow, the guarantees and the limits.
- [Sandbox composition reference](../../building/reference/sandbox-config.md): where each key is read.
