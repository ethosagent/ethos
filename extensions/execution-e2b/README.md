# @ethosagent/execution-e2b

## Purpose

Run a personality's tools in an [E2B](https://e2b.dev) cloud sandbox that sleeps when idle and wakes with its files and running processes intact. A goal can park for a day and come back to the same box, the same files and the same background server.

This package is a thin `SandboxProvider` (packages/types/src/sandbox-provider.ts) over the pinned `e2b@2.64.0` SDK. It only creates, runs in, pauses, resumes and kills boxes. Lifecycle policy, the ledger, the reapers, per-exec secrets and their scrub live in `@ethosagent/execution-sandbox`, whose `SandboxLifecycleManager` is the only caller of these methods (`extensions/execution-sandbox/src/__tests__/single-owner.test.ts`).

## Public surface

| Export | Kind | One line |
|---|---|---|
| `createE2BSandboxProvider(ctx, deps?)` | function | The provider; `ctx` is a `SandboxProviderFactory` context, `deps.client` swaps the SDK facade. |
| `createE2BClient(conn)` | function | The real `E2BClientLike` over the SDK; loads `e2b` on first use. |
| `e2bCapabilities({ domain })` | function | The declared `SandboxCapabilities`. |
| `E2B_API_KEY_REF`, `E2B_DEFAULT_DOMAIN` | constants | `execution/e2b/api_key`; `e2b.app`. |
| `E2BClientLike`, `E2BClientFactory`, `E2BConnection` | types | The facade the provider talks to. |

## Configuration

| Key | Holds |
|---|---|
| `execution.sandbox.providers.e2b.apiKey` | `${secrets:execution/e2b/api_key}`; Settings writes it write-only. |
| `execution.sandbox.providers.e2b.domain` | A BYOC or self-hosted endpoint. Set = a region pin is honoured. |
| `execution.sandbox.providers.e2b.template` | Overrides `execution.sandbox.template` for E2B. |

## Declared capabilities

| Capability | Value | Why |
|---|---|---|
| `hibernate` | `memory` | `pause({ mode: 'full' })` keeps processes; `mode: 'filesystem'` keeps files only. |
| `resumeIdentity` | `same` | `Sandbox.connect(id)` resumes the same box. |
| `snapshot` | `true` | `createSnapshot` (filesystem only), then `Sandbox.create(snapshotId)`. |
| `snapshotTtlMs` | `null` | E2B snapshots persist until deleted. |
| `egress` | `cidr+domain` | `network.allowOut` takes CIDRs and hostnames; `denyOut: ['0.0.0.0/0']` closes the rest. |
| `egressDeny` | `cidr` | `denyOut` takes CIDRs only (d.ts:3198: domain names are not supported for deny rules). `egressPlan` therefore turns a hostname deny into block, `honoured: false` (`extensions/execution-sandbox/src/egress.ts`, `__tests__/egress.test.ts` "egressPlan: egressDeny"). |
| `stdin` | `true` | Background command, `sendStdin`, `closeStdin`, `wait`. |
| `idleBackstop` | `pause` | `lifecycle: { onTimeout: 'pause', autoResume: false }`, `timeoutMs` = backstop. |
| `regions` | `unpinnable`, or `operator` with a `domain` | `SandboxOpts` has no region field. |
| `fork`, `ports`, `egressLive` | `false`, `none`, `false` | The SDK has `fork` and `getHost`; this adapter does not implement them. `updateNetwork` is used only by the credential proxy. |
| `credentialProxy` | `true` | `bindCredentialProxy` sends `updateNetwork` with per-host `rules` header transforms (`networkUpdateFor`, src/map.ts); see below. |
| `maxSessionMs` | 86 400 000 | E2B Pro's longest run between pauses (Hobby: 1 h). |

## Credential proxy

A proxied `execution.sandbox.env.<NAME>` reaches the box's HTTPS requests to its hosts as a header that E2B's egress proxy adds outside the box (TLS intercepted with an E2B CA). HTTPS only: plain HTTP gets no header. The provider sees the value, and `getInfo` returns rule values, so the adapter never logs or returns network info and a bind error names hosts only (pinned by `__tests__/credential-proxy.test.ts`). Unverified until a `test:live` run (`E2B_LIVE_VERIFIED`, set `ETHOS_LIVE_PROXY_ALLOWED_HOST`/`_OTHER_HOST` for the kit case): whether the default template trusts the CA, and whether rules survive pause.

## Seam

Archcheck layer `extensions`; imports `@ethosagent/types`, `zod` and `e2b`. Wiring registers it as `e2b` in `registerBuiltinSandboxProviders` (packages/wiring/src/compose-sandbox.ts) and passes the provider block minus the key (`sandboxProviderFactoryConfig`, packages/config). Enforcers:

- The key comes from the vault and is passed to every SDK call explicitly, with `domain`, `apiUrl` and `debug: false`, so no ambient `E2B_API_KEY`/`E2B_DOMAIN`/`E2B_DEBUG` decides where it goes: `createE2BClient` (src/client.ts), `__tests__/client.test.ts`.
- `isAvailable()` is a vault presence check and never dials E2B: `__tests__/provider-recorder.test.ts` ("isAvailable is a vault presence check"), `packages/wiring/src/__tests__/sandbox-e2b-wiring.test.ts`.
- `create` never sends `envs`: `createOptsFor` (src/map.ts), `__tests__/map.test.ts`, kit case `create-carries-no-secrets`.
- A region pin without `domain` is refused before any call: `createOptsFor`, `__tests__/provider-recorder.test.ts`.
- `list` re-filters by tag, so the orphan reaper never sees another deployment's box even if the server ignores the query: `__tests__/provider-recorder.test.ts`.
- Server responses are narrowed with Zod, never cast: `narrow` (src/schemas.ts).
- No `process.env`: `__tests__/no-process-env.test.ts`.

- E2B lets an `allowOut` entry beat a `denyOut` entry, so the cloud-metadata deny floor would lose to an allowed CIDR that overlaps it (`169.254.0.0/16`, `0.0.0.0/0`, `::/0`, `100.64.0.0/10`, which holds `100.100.100.200`) or to a metadata hostname. `egressPlan` refuses any such plan before it reaches `networkFor`: the box gets no egress, `honoured: false`, and the reason names the entry (`floorBreach`, extensions/execution-sandbox/src/egress.ts). Pinned by the kit case `egress-floor-never-allowed` and `__tests__/map.test.ts` ("the metadata floor stays closed").

- A deny entry beyond the metadata floor under an allowlist is refused (`unsupported`, naming the entry), because an allowed entry beats a denied one on E2B and the deny would not apply: `assertNoCarvedDeny` (src/map.ts), `__tests__/map.test.ts`.
- A mixed hostname-plus-CIDR allowlist sends both lists in `allowOut` (`networkFor`, src/map.ts; `__tests__/map.test.ts`).
- `restore` re-applies the spec's egress with `updateNetwork` right after `connect` (a box resumes with the config it was paused with); a plan the adapter refuses fails before any call, a failing `updateNetwork` rejects the restore, and the credential proxy then rebinds on top: `restore` (src/index.ts), `__tests__/restore-egress.test.ts`.

Limitations: a `*.` hostname allow entry is not matched against the metadata hostnames, and the floor is a CIDR deny, so a hostname that resolves into the floor is refused only when it is a known metadata name (`isCloudMetadataHost`, @ethosagent/safety-network). `E2B_SANDBOX_URL` (deprecated) in the host env still overrides the per-box URL. E2B snapshots never expire on their own; `deleteSnapshot` (`Sandbox.deleteSnapshot`, d.ts:10724) removes one and resolves for an unknown id (`__tests__/delete-snapshot.test.ts`). `memoryMb` is not sent: E2B sizes memory by template. A command without `timeoutMs` gets the SDK's 60 s default. A restore of a box paused by another process reports `processesPreserved: false`.

## Testing

```
pnpm vitest run extensions/execution-e2b
```

The live suite (real boxes, real cost) is opt-in and never part of `pnpm test`:

```
ETHOS_LIVE_SANDBOX=e2b E2B_API_KEY=<your-key> pnpm --filter @ethosagent/execution-e2b test:live
```
