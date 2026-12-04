# @ethosagent/execution-modal

## Purpose

Run a personality's tools in a [Modal](https://modal.com) sandbox that is snapshotted when idle and recreated from the snapshot on the next command. The files survive; running processes do not.

This package is a thin `SandboxProvider` (packages/types/src/sandbox-provider.ts) over the pinned `modal@0.11.1` SDK. It only creates, runs in, snapshots, recreates and terminates boxes. Lifecycle policy, the ledger, the reapers, per-exec secrets and their scrub live in `@ethosagent/execution-sandbox`, whose `SandboxLifecycleManager` is the only caller of these methods (`extensions/execution-sandbox/src/__tests__/single-owner.test.ts`).

## Public surface

| Export | Kind | One line |
|---|---|---|
| `createModalSandboxProvider(ctx, deps?)` | function | The provider; `ctx` is a `SandboxProviderFactory` context, `deps.client` swaps the SDK facade. |
| `createModalClient(conn)` | function | The real `ModalClientLike` over the SDK; loads `modal` on first use. |
| `modalCapabilities({ snapshotTtlMs })` | function | The declared `SandboxCapabilities`. |
| `MODAL_TOKEN_ID_REF`, `MODAL_TOKEN_SECRET_REF`, `MODAL_DEFAULT_APP`, `PROVIDER_NAME` | constants | `execution/modal/token_id`, `execution/modal/token_secret`, `ethos-sandbox`, `modal`. |
| `ModalClientLike`, `ModalClientFactory`, `ModalConnection`, `ModalCreateOpts` | types | The facade the provider talks to. |

## Configuration

| Key | Holds |
|---|---|
| `execution.sandbox.providers.modal.tokenId` | `${secrets:execution/modal/token_id}`; Settings writes it write-only. |
| `execution.sandbox.providers.modal.tokenSecret` | `${secrets:execution/modal/token_secret}`; write-only. |
| `execution.sandbox.providers.modal.app` | The Modal App boxes live under (default `ethos-sandbox`, created if missing). |
| `execution.sandbox.providers.modal.environment` | A Modal environment name; empty = the token's default. |
| `execution.sandbox.providers.modal.template` | A registry image tag; overrides `execution.sandbox.template`. Unset with the `default` template = `debian:bookworm-slim` plus git, curl, ca-certificates. |
| `execution.sandbox.providers.modal.snapshotTtlHours` | Lifetime of a hibernate snapshot image; default 720 (30 days); also `capabilities.snapshotTtlMs`. |
| `execution.sandbox.providers.modal.gpu` | A Modal GPU spec for every box, e.g. `T4` or `A100:2`; empty = none. |

## Declared capabilities

| Capability | Value | Why |
|---|---|---|
| `hibernate` | `filesystem` | `snapshotFilesystem({ ttlMs })` then `terminate`. Memory snapshots are alpha and stay off (plan 08 D6). |
| `resumeIdentity` | `new` | A restore creates a new box from the image. |
| `snapshot` | `true` | `snapshotFilesystem` on a running box, then `sandboxes.create` from `images.fromId`. |
| `snapshotTtlMs` | 30 days, or the configured ttl | `ttlMs` is a hard cutoff from creation (`SandboxSnapshotFilesystemParams`). |
| `egress` | `cidr+domain` | `outboundCidrAllowlist` / `outboundDomainAllowlist` / `blockNetwork`. Allowlists only, so `open` is sent as IPv4 minus the metadata floor. |
| `egressLive` | `false` | `updateNetworkPolicy` exists but is not wired. |
| `idleBackstop` | `terminate` | `idleTimeoutMs` terminates the box; Ethos hibernates before it fires. |
| `gpu` | `true` | `gpu?: string` on create (via `providers.modal.gpu`). |
| `regions` | `operator` | `regions?: string[]` is free-form; the .d.ts lists no names. |
| `maxSessionMs` | 86 400 000 | `timeoutMs` ceiling (docs-sourced). |
| `stdin` | `true` | `ContainerProcess.stdin` is a writable stream. |
| `fork`, `ports`, `selfHosted` | `false`, `none`, `false` | Not implemented. |
| `credentialProxy` | `false` | `experimentalOutboundPolicy.withHeaderReplacement` exists but is experimental, and a live replace works only on a box created with a policy (every create would need one). A proxied binding is refused (`credential-proxy-unsupported`). |

## Seam

Archcheck layer `extensions`; imports `@ethosagent/types`, `@ethosagent/execution-sandbox`, `zod` and `modal`. Enforcers:

- The tokens come from the vault and are passed to the SDK explicitly (`createModalClient`, src/client.ts; `__tests__/client.test.ts`).
- `isAvailable()` is a vault presence check of both tokens and never dials Modal: `__tests__/provider-recorder.test.ts` ("isAvailable is a vault presence check").
- `create` never sends `env` or `secrets`: `createOptsFor` (src/map.ts), `__tests__/map.test.ts`, kit case `create-carries-no-secrets`.
- Egress fails closed: `networkFor` (src/map.ts) maps an `open` plan to `outboundCidrAllowlist` = the IPv4 space minus every IPv4 deny entry, the metadata floor always (`subtractV4`, `@ethosagent/execution-sandbox` src/cidr.ts), so IPv6 stays blocked; it refuses an `open` plan with a hostname deny, an allow entry overlapping the floor, a deny entry beyond the floor on an allowlist, and hosts plus CIDRs together. Pinned by `__tests__/map.test.ts`, `__tests__/egress-matrix.test.ts` and the kit cases `egress-fail-safe` and `egress-floor-never-allowed`. Unverified: Modal's cap on allowlist size, and that a CIDR allowlist blocks IPv6 and leaves DNS working.
- `list` re-filters by tag and reads created-at from the adapter's `ethos.created_ms` tag (the SDK's `Sandbox` has no `createdAt`), so the orphan reaper never sees another deployment's box and never reaps a fresh one: `__tests__/provider-recorder.test.ts`.
- `destroy` deletes the handle's `snapshotRef` (the latest checkpoint or hibernate image, carried by `handleOfRow`; after a restore that is the source image). The adapter keeps no record of consumed images: the manager drops a superseded ref after its ledger write. `deleteSnapshot` is an idempotent `images.delete` (a gone image resolves, any other failure rejects; only a seed row's ref is then kept for a retry, `forgetSeedSnapshot`, while a checkpoint or hibernate drop is logged and the image expires with its ttl): `__tests__/delete-snapshot.test.ts`.
- `restore` returns the source image as `snapshotRef`, so a restored box that idles out before its first checkpoint can be restored again; the manager's checkpoint drop of that ref is safe because the new ref lands first (execution-sandbox `checkpoint.ts` `take`, pinned by its `__tests__/checkpoint.test.ts`); the restored-ref return itself is pinned by `__tests__/delete-snapshot.test.ts`.
- An expired or deleted image is `snapshot_expired` on restore and on a seed create (`images.fromId` throws `NotFoundError`): `__tests__/provider-recorder.test.ts`.
- Server responses are narrowed with Zod, never cast: `narrow` (src/schemas.ts).
- No `process.env`: `__tests__/no-process-env.test.ts`.

Limitations and open unknowns:

- `snapshotOnExecEnd` (`execution.sandbox.providers.modal.snapshotOnExecEnd`, default true, Settings row "Snapshot after every command"): the manager takes one filesystem snapshot per command end (`ExecEndCheckpoints`, `checkpoint.test.ts`) because `idleTimeoutMs` terminates the box with no warning. Cost: one image per command end until the snapshot ttl; a checkpoint orphaned by a crash expires by ttl. Applies at gateway restart.
- `sandboxV2` defaults to true in `modal@0.11.1`, so `sandboxes.create` without a GPU takes the experimental V2 backend, whose documented feature list does not mention egress allowlists or `idleTimeoutMs`. The live suite (`live.e2e.ts`, `egress-block-blocks`, `egress-allow-host`) must confirm enforcement before the provider is offered. A host `MODAL_SANDBOX_V2`, `MODAL_PROFILE` or `MODAL_SERVER_URL` still applies (no SDK param overrides them).
- An aborted exec stops reading but the remote command keeps running (`ContainerProcess` has no kill).
- No `touch`: Modal has no call that extends an idle timeout.
- CPU: the port's vCPUs are sent as physical cores (`cpu / 2`), matching the `modal` pricing row (one core = two vCPUs); unverified against a real bill.

## Testing

```sh
pnpm vitest run extensions/execution-modal
ETHOS_LIVE_SANDBOX=modal MODAL_TOKEN_ID=... MODAL_TOKEN_SECRET=... \
  pnpm --filter @ethosagent/execution-modal test:live   # opt-in, costs money
```
