# @ethosagent/execution-agentcore

## Purpose

Run a personality's tools in an [AWS Bedrock AgentCore Code Interpreter](https://aws.amazon.com/bedrock/agentcore/) session. A session has no pause or snapshot: files survive a hibernate only when the operator mounts an EFS or S3 Files access point at `/workspace`.

This package is a thin `SandboxProvider` (packages/types/src/sandbox-provider.ts) over the pinned `@aws-sdk/client-bedrock-agentcore` and `-control` 3.1169.0. It only starts, runs in, stops and lists sessions. Lifecycle policy, the ledger, the reapers, per-exec secrets and their scrub live in `@ethosagent/execution-sandbox`, whose `SandboxLifecycleManager` is the only caller of these methods (`extensions/execution-sandbox/src/__tests__/single-owner.test.ts`).

## Public surface

| Export | Kind | One line |
|---|---|---|
| `createAgentCoreSandboxProvider(ctx, deps?)` | function | The provider; `deps.client` swaps the SDK facade. |
| `createAgentCoreClient(conn)` | function | The real `AgentCoreClientLike`; loads both SDKs on first use. |
| `agentcoreCapabilities({ region, mount, networkMode })` | function | The declared `SandboxCapabilities`. |
| `AGENTCORE_ACCESS_KEY_ID_REF`, `AGENTCORE_SECRET_ACCESS_KEY_REF`, `AGENTCORE_SESSION_TOKEN_REF` | constants | `execution/agentcore/access_key_id`, `secret_access_key`, `session_token`. |
| `AGENTCORE_DEFAULT_INTERPRETER`, `PROVIDER_NAME` | constants | `aws.codeinterpreter.v1`, `agentcore`. |
| `AGENTCORE_LIVE_VERIFIED` | constant | `false`: no run against a real account is recorded. |
| `AgentCoreClientLike`, `AgentCoreClientFactory`, `AgentCoreConnection`, `AgentCoreCredentials` | types | The facade the provider talks to. |

## Configuration

Keys are `execution.sandbox.providers.agentcore.<key>` (`SANDBOX_PROVIDER_FIELDS`, packages/config/src/builders/sandbox.ts).

| Key | Holds |
|---|---|
| `accessKeyId`, `secretAccessKey`, `sessionToken` | Vaulted, write-only. The token is optional. |
| `region` | Required. The host `AWS_REGION` is deliberately not read. |
| `codeInterpreterId` | Default `aws.codeinterpreter.v1`. |
| `networkMode` | `SANDBOX` (default), `PUBLIC` or `VPC`. Must equal the interpreter's real mode. |
| `workspaceMount` | `<efs\|s3files>\|<fileSystemArn>\|<accessPointArn>\|/workspace`; empty = no mount. |
| `acceptUnfilteredEgress` | `false` by default. See Seam. |

## Declared capabilities

| Capability | Value | Why |
|---|---|---|
| `hibernate` | `filesystem` with a mount, else `none` | `hibernate` stops the session; the files stay on the mount. |
| `resumeIdentity` | `new` with a mount, else `same` | A restore starts a new session on the mount. |
| `snapshot`, `snapshotTtlMs` | `false`, `null` | No snapshot call exists. |
| `egress` | `onoff` on `SANDBOX`, else `none` | Network mode belongs to the interpreter. |
| `egressLive` | `false` | Not implemented. |
| `idleBackstop` | `terminate` | `sessionTimeoutSeconds` is absolute from start; there is no `touch`. |
| `maxSessionMs` | 28 800 000 | `MAX_SESSION_SECONDS` (src/map.ts). |
| `regions` | the configured region, else `unpinnable` | |
| `stdin`, `gpu`, `fork`, `selfHosted`, `ports` | `false`, `false`, `false`, `false`, `none` | Not in the Invoke tool list. |
| `credentialProxy` | `false` | The interpreter network is `networkMode` + `vpcConfig` only; there is no outbound header injection. A proxied binding is refused (`credential-proxy-unsupported`). |

Declared by `agentcoreCapabilities` (src/map.ts).

## Seam

Archcheck layer `extensions`; imports `@ethosagent/types`, `@ethosagent/execution-sandbox`, `zod` and the two AWS SDK clients. Enforcers:

- Credentials come from the vault and go to the SDK as an explicit `credentials` object, so the AWS default chain never applies: `createAgentCoreClient` (src/client.ts), pinned by `__tests__/client.test.ts` with `AWS_ACCESS_KEY_ID`, `AWS_PROFILE` and `AWS_ENDPOINT_URL` set.
- `isAvailable()` is a vault and region presence check and never dials AWS: `__tests__/provider-recorder.test.ts`.
- Egress fails closed. A `SANDBOX` interpreter enforces: `open` runs narrower (no network), a block runs. `PUBLIC` and `VPC` declare `egress: 'none'` (`agentcoreCapabilities`) and `checkEgress` (src/map.ts) refuses every plan, the metadata floor included, unless `acceptUnfilteredEgress` is `true`; then it runs and logs a warning. `checkEgress` is the second line behind `withEgressGuard` (`@ethosagent/execution-sandbox`), which refuses first. Pinned by `__tests__/egress-matrix.test.ts` and `__tests__/map.test.ts`.
- The configured `networkMode` is compared with the real interpreter (`GetCodeInterpreter`) before the first create, and a mismatch is refused: `verifiedMode` (src/index.ts), `__tests__/provider-recorder.test.ts`.
- `list` decodes the tags from the session name and never returns a session this adapter did not name: `decodeSessionName` (src/map.ts), `__tests__/provider-recorder.test.ts`.
- Server responses are narrowed with Zod, never cast: `narrow` (src/schemas.ts).
- No `process.env`: `__tests__/no-process-env.test.ts`.

Limitations and open unknowns:

- A `workspaceMount` is one shared file tree for every workspace (the access point is a single directory), so it suits a single-tenant deployment only. `destroy` does not empty it.
- If the managed `aws.*` interpreter cannot be read on the control plane, the configured `networkMode` is trusted (`verifiedMode`). Unverified against AWS; the id `aws.codeinterpreter.v1` is from the AWS docs, not the SDK.
- `executeCommand` takes only `command`, so env and cwd ride in the command text (`shellCommand`, src/map.ts). Values travel in the command line.
- A timed-out or aborted command keeps running in the session until its TTL or `destroy`.
- A session carries no tags; they are encoded in its `name`. The name's charset and length limit are not in the SDK types.
- Whether a mount requires `networkMode: VPC`, and whether output streams incrementally, are not settled.
- `AGENTCORE_LIVE_VERIFIED` is `false`: nothing here has run against a real account.
- Pricing: `packages/pricing/src/compute.ts` has an `agentcore` row with `source: 'unknown'` ($0, basis unknown), so `maxCostUsd` never trips for it.

## Testing

```sh
pnpm vitest run extensions/execution-agentcore
ETHOS_LIVE_SANDBOX=agentcore ETHOS_LIVE_AGENTCORE_REGION=... ETHOS_LIVE_AGENTCORE_ACCESS_KEY_ID=... \
  ETHOS_LIVE_AGENTCORE_SECRET_ACCESS_KEY=... \
  pnpm --filter @ethosagent/execution-agentcore test:live   # opt-in, costs money
```

Optional live variables: `ETHOS_LIVE_AGENTCORE_SESSION_TOKEN`, `_INTERPRETER_ID`, `_NETWORK_MODE`, `_MOUNT` (`live.e2e.ts` header).
