# @ethosagent/execution-daytona

## Purpose

Run a personality's tools in a [Daytona](https://www.daytona.io) sandbox that is stopped when idle (disk kept) and started again on the next command. With the `memory` opt-in, a `linux-vm` box is paused instead and keeps its processes.

This package is a thin `SandboxProvider` (packages/types/src/sandbox-provider.ts) over the `.v0` client of the pinned `@daytona/sdk@2.0.0`. It only creates, runs in, stops, pauses, starts and deletes boxes. Lifecycle policy, the ledger, the reapers, per-exec secrets and their scrub live in `@ethosagent/execution-sandbox`, whose `SandboxLifecycleManager` is the only caller of these methods (`extensions/execution-sandbox/src/__tests__/single-owner.test.ts`).

## Public surface

| Export | Kind | One line |
|---|---|---|
| `createDaytonaSandboxProvider(ctx, deps?)` | function | The provider; `deps.client` swaps the SDK facade. |
| `createDaytonaClient(conn)` | function | The real `DaytonaClientLike` over the SDK `.v0` client. |
| `daytonaCapabilities({ memory })` | function | The declared `SandboxCapabilities`. |
| `DAYTONA_API_KEY_REF`, `PROVIDER_NAME` | constants | `execution/daytona/api_key`, `daytona`. |
| `DAYTONA_LIVE_VERIFIED` | constant | `false`: no run against a real account is recorded. |
| `DaytonaClientLike`, `DaytonaClientFactory`, `DaytonaConnection`, `DaytonaCreateOpts` | types | The facade the provider talks to. |

## Configuration

Keys are `execution.sandbox.providers.daytona.<key>` (`SANDBOX_PROVIDER_FIELDS`, packages/config/src/builders/sandbox.ts).

| Key | Holds |
|---|---|
| `apiKey` | `${secrets:execution/daytona/api_key}`; vaulted, write-only. |
| `target` | `us` or `eu`; empty = the account default. |
| `hibernate` | `filesystem` (default) or `memory`. |

`execution.sandbox.template` is read as a Daytona snapshot name; the placeholder `default` leaves the account's default snapshot (`createOptsFor`, src/map.ts).

## Declared capabilities

| Capability | Value | Why |
|---|---|---|
| `hibernate` | `filesystem`, or `memory` by opt-in | `stop` keeps the disk; `pause` only on a `linux-vm`. |
| `resumeIdentity` | `same` | `start` resumes the same box. |
| `snapshot` | `true` | `createSnapshot` captures the filesystem. |
| `snapshotTtlMs` | `null` | Daytona keeps a snapshot until deleted. |
| `egress` | `cidr` | `networkAllowList` and `networkBlockAll`. |
| `egressLive`, `stdin`, `fork`, `gpu` | `false` | Not implemented or not offered by the call. |
| `idleBackstop` | `stop`, or `pause` with `memory` | `autoStopInterval` or `autoPauseInterval`. |
| `maxSessionMs` | `null` | `ttlMinutes` is never set. |
| `regions` | `us`, `eu` | `DAYTONA_REGIONS` (src/map.ts). |
| `ports`, `selfHosted` | `none`, `false` | Not implemented. |
| `credentialProxy` | `false` | Daytona's model differs: an org-scoped Secret with `hosts`, referenced at create, a placeholder in the box env. It needs a `SandboxSpec` field and Ethos-managed org secrets. A proxied binding is refused (`credential-proxy-unsupported`). |

Declared by `daytonaCapabilities` (src/map.ts); pinned by `__tests__/map.test.ts`.

## Seam

Archcheck layer `extensions`; imports `@ethosagent/types`, `@ethosagent/execution-sandbox`, `zod` and `@daytona/sdk`. Enforcers:

- The key comes from the vault and is passed to the SDK explicitly: `createDaytonaClient` (src/client.ts), `__tests__/client.test.ts` ("builds one SDK client with the vault key as its only option").
- `isAvailable()` is a vault presence check and never builds a client: `__tests__/provider-recorder.test.ts`.
- `create` never sends `envVars`, `secrets` or `volumes`: `createOptsFor` (src/map.ts), `__tests__/map.test.ts`.
- Egress fails closed. `networkFor` (src/map.ts) sends the allowed IPv4 ranges (all of IPv4 for `open`) minus every deny range and `METADATA_DENY`, always, through `subtractV4` and `v4RangeToCidrs` from `@ethosagent/execution-sandbox`. A hostname allow, an IPv6 or hostname entry, or an allow overlapping the floor becomes block-all. Pinned by `__tests__/map.test.ts` and `__tests__/egress-matrix.test.ts`.
- `list` re-filters by label, so the orphan reaper never sees another deployment's box: `__tests__/provider-recorder.test.ts`.
- A box in `error` or an unknown state is `unavailable`, never `gone`: `statusOf` (src/map.ts), `__tests__/provider-recorder.test.ts`.
- `hibernate` pauses only with the opt-in and a box of class `linux-vm`, otherwise it stops and reports `performed: 'filesystem'`: `__tests__/provider-recorder.test.ts`.
- Server responses are narrowed with Zod, never cast: `narrow` (src/schemas.ts).
- No `process.env`: `__tests__/no-process-env.test.ts`.

Limitations and open unknowns:

- The adapter binds the SDK's `.v0` client, because `.v2` cannot stop a Linux box and has no archive. If Daytona retires v0, the adapter needs a v2 rewrite.
- Output arrives as one stdout chunk after the command ends, with no separate stderr; stdin is refused. Streaming sessions are not used because they would put a secret in the command text.
- `autoArchiveInterval` is left at Daytona's default (7 days); Ethos does not derive it from `retainHours`.
- Storage cost while a box is stopped or archived is not priced.
- The IPv4-only allowlist cannot carry an IPv6 deny entry; it is not applied.
- `domainAllowList` exists in the SDK but is not used, so a host allowlist is blocked, not allowed.
- Seed snapshots cannot be deleted (the port has no delete method) and accumulate.
- Unverified: that `us` and `eu` are the real region ids, a cap on allowlist entries (an `open` plan is about 47 CIDRs; a rejection fails closed), `mkdir -p /workspace` as the default user, and which snapshot yields a `linux-vm`.
- `DAYTONA_LIVE_VERIFIED` is `false`: nothing here has run against a real account.
- Pricing: priced in `packages/pricing/src/compute.ts` (`source: 'vendor'`).

## Testing

```sh
pnpm vitest run extensions/execution-daytona
ETHOS_LIVE_SANDBOX=daytona DAYTONA_API_KEY=... \
  pnpm --filter @ethosagent/execution-daytona test:live   # opt-in, costs money
```

Optional: `ETHOS_LIVE_DAYTONA_HIBERNATE=memory` with `ETHOS_LIVE_DAYTONA_TEMPLATE` set to a `linux-vm` snapshot name (`live.e2e.ts` header).
