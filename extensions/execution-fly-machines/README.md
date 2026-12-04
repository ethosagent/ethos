# @ethosagent/execution-fly-machines

## Purpose

Run a personality's tools on a [Fly Machine](https://fly.io/docs/machines/) with one volume mounted at `/workspace`. The volume survives every hibernate and a cold boot; with `memory` hibernate a machine is suspended when it can be.

This package is a thin `SandboxProvider` (packages/types/src/sandbox-provider.ts) over the Machines REST API through an injected `fetch`, with no SDK. It only creates, runs in, suspends, stops, starts and deletes machines and their volumes. Lifecycle policy, the ledger, the reapers, per-exec secrets and their scrub live in `@ethosagent/execution-sandbox`, whose `SandboxLifecycleManager` is the only caller of these methods (`extensions/execution-sandbox/src/__tests__/single-owner.test.ts`).

Not offered yet: `FLY_MACHINES_MANIFEST.offeredInSettings` is `false` until the live exec spike (`src/__tests__/live.e2e.ts`) passes. A runtime does not register it, and `config.update` refuses it as the active provider (`packages/wiring/src/__tests__/sandbox-builtins.test.ts`).

## Public surface

| Export | Kind | One line |
|---|---|---|
| `createFlyMachinesSandboxProvider(ctx, deps)` | function | The provider; `deps.fetch` is the required transport, `deps.client` swaps the REST client. |
| `flyMachinesProviderFactory(deps)` | function | A `SandboxProviderFactory` bound to one `fetch`. |
| `createFlyClient(conn)`, `FLY_API_BASE` | function, constant | The real `FlyClientLike` and `https://api.machines.dev/v1`. |
| `flyCapabilities()` | function | The declared `SandboxCapabilities`. |
| `FLY_MACHINES_MANIFEST` | constant | Name, vault refs, config keys and `offeredInSettings: false`. |
| `FLY_API_TOKEN_REF`, `PROVIDER_NAME` | constants | `execution/fly-machines/api_token`, `fly-machines`. |
| `FLY_MACHINES_LIVE_VERIFIED` | constant | `false`: the live spike is pending. |
| `FlyApiError`, `FetchLike`, `FlyClientLike`, `FlyClientFactory`, `FlyConnection` | class, types | A failed REST call and the facade. |

## Configuration

Keys are `execution.sandbox.providers.fly-machines.<key>` (`SANDBOX_PROVIDER_FIELDS`, packages/config/src/builders/sandbox.ts).

| Key | Holds |
|---|---|
| `apiToken` | `${secrets:execution/fly-machines/api_token}`; vaulted, write-only. |
| `app` | Required: the Fly app machines and volumes live in. |
| `region` | Optional pin; a conflicting spec region is refused (`regionFor`, src/map.ts). |
| `volumeSizeGb` | Integer 1 to 500; default 5. |
| `image` | Default `docker.io/library/ubuntu:24.04`; overrides `execution.sandbox.template`. |
| `acceptUnfilteredEgress` | `false` by default. See Seam. |

## Declared capabilities

| Capability | Value | Why |
|---|---|---|
| `hibernate` | `memory` | `suspend`; a stop (`performed: 'filesystem'`) when the machine is over 2 GB or suspend fails. |
| `resumeIdentity` | `same` | `start` resumes the same machine. |
| `snapshot`, `snapshotTtlMs` | `false`, `null` | No seed snapshots; a `fromSnapshot` create is refused. |
| `egress` | `none` | Fly documents no outbound filtering. |
| `stdin` | `true` | `MachineExecRequest.stdin`. |
| `idleBackstop` | `none` | Autostop acts on proxy traffic only; there is no `touch`. |
| `gpu` | `false` | Fly rejects `gpu_kind`. |
| `regions` | `operator` | Pinned by the `region` key. |
| `egressLive`, `fork`, `selfHosted`, `ports`, `maxSessionMs` | `false`, `false`, `false`, `none`, `null` | Not implemented. |
| `credentialProxy` | `false` | The Machines API has no outbound filtering or injection; `superfly/tokenizer` is a proxy the operator deploys. A proxied binding is refused (`credential-proxy-unsupported`). |

Declared by `flyCapabilities` (src/map.ts); pinned by `__tests__/map.test.ts`.

## Seam

Archcheck layer `extensions`; imports `@ethosagent/types`, `@ethosagent/execution-sandbox` and `zod`. Enforcers:

- The adapter never reaches for a global `fetch`: `createFlyMachinesSandboxProvider` requires `deps.fetch`, and the only binding to the host `fetch` is `packages/wiring/src/sandbox-builtins.ts`. No test pins that the adapter avoids the global `fetch`; the `deps` type makes it required.
- Egress fails closed. `flyCapabilities` declares `egress: 'none'`, and `assertEgress` (src/map.ts) refuses every plan, `block` and the metadata floor included, unless `acceptUnfilteredEgress` is `true`; then it runs and `create` logs a warning. `assertEgress` is the second line behind `withEgressGuard` (`@ethosagent/execution-sandbox`), which refuses first. Pinned by `__tests__/egress-matrix.test.ts` and `__tests__/map.test.ts`.
- `isAvailable()` needs the token and `app` and never dials Fly: `__tests__/map.test.ts`.
- A machine that fails to come up has its volume removed, and `destroy` deletes the machine and its volume: `__tests__/provider-faults.test.ts`, `__tests__/recorded-http.test.ts`.
- A suspend over 2 GB or one that fails becomes a stop, and a cold boot after suspend reports `processesPreserved: false` (the boot id marker `BOOT_ID_KEY`): `__tests__/provider-faults.test.ts`, `__tests__/recorded-http.test.ts`.
- A held lease (409) is a retryable `busy` and nothing is mutated: `__tests__/recorded-http.test.ts`.
- `list` re-filters by tag and hides the marker key: `__tests__/provider-faults.test.ts`.
- Requests and shapes are replayed from recorded fixtures: `__tests__/recorded-http.test.ts`, `__tests__/fixtures/`.
- Server responses are narrowed with Zod, never cast: `narrow` (src/schemas.ts).
- No `process.env`: `__tests__/no-process-env.test.ts`.

Limitations and open unknowns:

- With `acceptUnfilteredEgress` the box can reach any address, cloud metadata endpoints included.
- Exec is not streaming: output arrives whole. There is no `cwd` or `env` field, so both are wrapped into the command (`execCommand`, src/map.ts), and files are emulated over exec with base64 (`__tests__/client.test.ts`).
- Suspend is not guaranteed to keep a snapshot; the boot id compare is the adapter's own marker, since Fly reports no such thing.
- Exec timeout behaviour, the 413 size limits, dotted metadata keys, lease-nonce rules for start and stop, and volume delete right after a machine destroy are unverified until the live spike.
- `FLY_MACHINES_LIVE_VERIFIED` is `false`: nothing here has run against a real account.
- Pricing: `packages/pricing/src/compute.ts` has a `fly-machines` row with `source: 'unknown'` ($0, basis unknown), so `maxCostUsd` never trips for it.

## Testing

```sh
pnpm vitest run extensions/execution-fly-machines
ETHOS_LIVE_SANDBOX=fly-machines FLY_API_TOKEN=... ETHOS_LIVE_FLY_APP=... \
  pnpm --filter @ethosagent/execution-fly-machines test:live   # opt-in, costs money
```

Optional: `ETHOS_LIVE_FLY_REGION`, `ETHOS_LIVE_FLY_IMAGE` (`live.e2e.ts` header).
