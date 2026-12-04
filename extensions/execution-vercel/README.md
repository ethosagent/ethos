# @ethosagent/execution-vercel

## Purpose

Run a personality's tools in a [Vercel Sandbox](https://vercel.com/docs/vercel-sandbox): a persistent, named sandbox that snapshots its filesystem when stopped and resumes as a new session of the same name. Files survive; running processes do not.

This package is a thin `SandboxProvider` (packages/types/src/sandbox-provider.ts) over the pinned `@vercel/sandbox@4.0.0`. It only creates, runs in, stops, resumes and deletes sandboxes. Lifecycle policy, the ledger, the reapers, per-exec secrets and their scrub live in `@ethosagent/execution-sandbox`, whose `SandboxLifecycleManager` is the only caller of these methods (`extensions/execution-sandbox/src/__tests__/single-owner.test.ts`).

## Public surface

| Export | Kind | One line |
|---|---|---|
| `createVercelSandboxProvider(ctx, deps?)` | function | The provider; `deps.client` swaps the SDK facade, `deps.now` the clock. |
| `createVercelClient(conn)` | function | The real `VercelClientLike`; loads the SDK on first use. |
| `vercelCapabilities({ plan })` | function | The declared `SandboxCapabilities`. |
| `VERCEL_PLAN_MAX_MS`, `VERCEL_REGIONS` | constants | Session ceilings (hobby 45 min, pro 24 h) and the 19 SDK regions. |
| `VERCEL_TOKEN_REF`, `PROVIDER_NAME` | constants | `execution/vercel/token`, `vercel`. |
| `VERCEL_LIVE_VERIFIED` | constant | `false`: no run against a real account is recorded. |
| `VercelClientLike`, `VercelClientFactory`, `VercelConnection`, `VercelCreateOpts`, `VercelRunOpts` | types | The facade the provider talks to. |

## Configuration

Keys are `execution.sandbox.providers.vercel.<key>` (`SANDBOX_PROVIDER_FIELDS`, packages/config/src/builders/sandbox.ts).

| Key | Holds |
|---|---|
| `token` | `${secrets:execution/vercel/token}`; vaulted, write-only. |
| `teamId`, `projectId` | Required with the token; all three are passed to the SDK. |
| `plan` | `hobby` (default, 45 min sessions) or `pro` (24 h). The SDK cannot tell the plan. |
| `image` | An image name; overrides `execution.sandbox.template`. Unset with `default` = the SDK default image. |

## Declared capabilities

| Capability | Value | Why |
|---|---|---|
| `hibernate` | `filesystem` | A persistent sandbox snapshots on `stop`. |
| `resumeIdentity` | `same` | `Sandbox.get({ name, resume })` starts a new session of the same named sandbox. |
| `snapshot`, `snapshotTtlMs` | `true`, 30 days | `snapshot` is a create source; the ttl is set explicitly (`VERCEL_SNAPSHOT_TTL_MS`). |
| `egress` | `cidr+domain` | `networkPolicy` with domain allow and subnet allow/deny. |
| `egressLive` | `true` | `update({ networkPolicy })`; used on restore and by the credential proxy. |
| `idleBackstop` | `stop` | A wall-clock `timeout`; `touch` tops it up with `extendTimeout`. |
| `maxSessionMs` | 2 700 000 (hobby) or 86 400 000 (pro) | From the plan text, not the SDK. |
| `stdin` | `true` | `stdin` plus `writeStdin`. |
| `regions` | the 19 `VERCEL_REGIONS` | |
| `credentialProxy` | `true` | `bindCredentialProxy` sends `update({ networkPolicy })` in the record form: each rule host gets `[{ transform: [{ headers }] }]`, other allowed domains `[]` (`proxyNetworkPolicyFor`, src/map.ts). |
| `gpu`, `fork`, `selfHosted`, `ports` | `false`, `false`, `false`, `none` | Not implemented. |

Declared by `vercelCapabilities` (src/map.ts); pinned by `__tests__/map.test.ts`.

## Credential proxy

A proxied `execution.sandbox.env.<NAME>` is a header Vercel's network proxy adds outside the box, for the listed hosts only (TLS terminated for those domains with a per-sandbox CA). The provider sees the value; a bind error names hosts only and nothing logs the policy (pinned by `__tests__/credential-proxy.test.ts`). A `deny-all` plan cannot carry a rule and is refused. Unverified until a `test:live` run (`VERCEL_LIVE_VERIFIED`): whether a `stop` snapshot keeps the policy, and whether `headerNames` readback is redacted.

## Seam

Archcheck layer `extensions`; imports `@ethosagent/types`, `@ethosagent/execution-sandbox`, `zod` and `@vercel/sandbox`. Enforcers:

- Token, team and project are all passed on every SDK call, so the SDK's ambient OIDC fallback never applies: `createVercelClient` (src/client.ts), `__tests__/client.test.ts`.
- `isAvailable()` needs all three and never dials Vercel: `__tests__/provider-recorder.test.ts`.
- `create` never sends `env`: `createOptsFor` (src/map.ts), `__tests__/map.test.ts`.
- Egress fails closed. `networkPolicyFor` (src/map.ts) always puts `METADATA_DENY` in `subnets.deny`, which the SDK documents as taking precedence over allows. It refuses a hostname deny (Vercel has no domain deny list) and an allow that overlaps the floor. Pinned by `__tests__/map.test.ts` and `__tests__/egress-matrix.test.ts` (`openHostDeny -> refuse`).
- A stop that reports no snapshot is a failure, not a silent loss: `hibernate` (src/index.ts), `__tests__/provider-recorder.test.ts`.
- `restore` re-applies the spec's egress to the stopped sandbox before the new session starts: `__tests__/provider-recorder.test.ts`.
- `list` filters by one tag server-side and re-filters every tag, so the orphan reaper never sees another deployment's box: `__tests__/provider-recorder.test.ts`.
- Server responses are narrowed with Zod, never cast: `narrow` (src/schemas.ts).
- No `process.env`: `__tests__/no-process-env.test.ts`.

Limitations and open unknowns:

- The 45 min and 24 h ceilings come from Vercel's plan text, not the SDK; `plan` is operator config.
- A sandbox holds at most 5 tags (`createOptsFor` refuses more). Tag-key rules for dotted keys such as `ethos.deployment` are unverified.
- Seed snapshots cannot be deleted (the port has no delete method); they rely on the 30 day expiry. `destroy` keeps orphan snapshots.
- Unverified: IPv6 entries in `subnets.deny` (the floor has one), whether a raw-IP connection passes an `open` plan, whether a timeout stop snapshots the disk, valid `vcpus` values, and whether `writeFiles` creates parent directories.
- `snapshot` stops the sandbox while it runs; a persistent sandbox wakes on its next call.
- `VERCEL_LIVE_VERIFIED` is `false`: nothing here has run against a real account.
- Pricing: `packages/pricing/src/compute.ts` has a `vercel` row with `source: 'unknown'` ($0, basis unknown), so `maxCostUsd` never trips for it.

## Testing

```sh
pnpm vitest run extensions/execution-vercel
ETHOS_LIVE_SANDBOX=vercel VERCEL_TOKEN=... VERCEL_TEAM_ID=... VERCEL_PROJECT_ID=... \
  pnpm --filter @ethosagent/execution-vercel test:live   # opt-in, costs money
```

Optional: `ETHOS_LIVE_VERCEL_PLAN=pro` (`live.e2e.ts` header).
