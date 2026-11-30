---
title: "Add a sandbox provider"
description: "Ship a plugin that registers a cloud sandbox provider with declared Settings fields and pricing, then test it with the contract kit."
kind: how-to
audience: developer
slug: add-a-sandbox-provider
time: "30 min"
updated: 2026-11-30
---

## Task

Ship a [plugin](../../getting-started/glossary.md#plugin) (a package that adds tools, providers or hooks at load time) that registers a sandbox provider: one thin adapter over a vendor's box API.

## Result

Operators see your provider in Settings with your fields and your compute rate. Ethos keeps hibernation policy, the lease-fenced ledger, the reapers, egress mapping, per-exec secrets and pricing (`@ethosagent/execution-sandbox`). You write only the adapter.

The adapter implements `SandboxProvider` from `packages/types/src/sandbox-provider.ts`: 10 required methods (`isAvailable`, `create`, `exec`, `hibernate`, `restore`, `destroy`, `status`, `list`, `readFile`, `writeFile`), 6 optional ones (`exposePort`, `fork`, `touch`, `snapshot`, `bindCredentialProxy`, `deleteSnapshot`), and a `SandboxCapabilities` object that states what the vendor really does. The background is in [Why is a sandbox provider a new contract type?](../explanation/sandbox-provider-governance.md).

## Prereqs

- Node 24+, pnpm, a working Ethos install.
- A vendor API that can create, run in, pause, resume and delete a box.
- The worked example: `examples/plugins/sandbox-provider/`. Every sample below comes from it.

## Steps

### 1. Declare the plugin

```json title="examples/plugins/sandbox-provider/package.json"
"ethos": {
  "type": "plugin",
  "pluginContractMajor": 4,
  "pluginApi": "1.0.0"
}
```

`pluginContractMajor` must equal `PLUGIN_CONTRACT_MAJOR` in `packages/plugin-contract/src/version.ts`, which is 4.

### 2. Register the provider

```ts title="examples/plugins/sandbox-provider/src/index.ts"
export function activate(api: EthosPluginApi): void {
  api.registerSandboxProvider('local', localSandboxFactory, {
    settings: LOCAL_SETTINGS,
    pricing: LOCAL_PRICING,
  });
}
```

The provider is named `<pluginId>/<name>`, where `<pluginId>` is the canonical form of the plugin's raw id. The raw id is the install directory name (or `ethos.id`, or the npm name without its `@scope/`). The canonical form is lowercase letters, digits and `-`: every other run of characters becomes one `-`, a leading `-` is dropped, and it is cut at 64 (`canonicalPluginId`, `packages/types/src/plugin-id.ts`; applied by `qualifyCanonicalPluginName`, `packages/plugin-sdk/src/register-sandbox-provider.ts`). So `~/.ethos/plugins/sandbox-example/` yields `sandbox-example/local`, and `~/.ethos/plugins/Acme.IO_co/` yields `acme-io-co/local`. The same canonical id is what `execution.sandbox.trustedPlugins` names and what the Settings picker offers. The `<name>` part must already be lowercase letters, digits and `-`, or registration is refused. `DefaultSandboxProviderRegistry.register` refuses a bad declaration through `sandboxProviderOptionsError` (`packages/types/src/sandbox-provider-options.ts`).

### 3. Implement the adapter

The factory returns a `SandboxProvider`. State only the capabilities the vendor keeps.

```ts title="examples/plugins/sandbox-provider/src/provider.ts"
export const LOCAL_CAPABILITIES: SandboxCapabilities = {
  provider: PROVIDER_NAME,
  hibernate: 'filesystem',
  resumeIdentity: 'same',
  egress: 'cidr+domain',
  stdin: true,
  // …
};

return {
  capabilities: { ...LOCAL_CAPABILITIES, ...o.claims },
  async isAvailable() { /* GET /health */ },
  create,
  exec(h, cmd, opts): AsyncIterable<ExecChunk> { /* … yield stdout, stderr, then exit */ },
  async hibernate(h) {
    await call('POST', `${box(h)}/hibernate`);
    return { handle: { ...h }, performed: 'filesystem' };
  },
  // restore, destroy, status, list, readFile, writeFile
};
```

Map vendor failures to `SandboxProviderError(code, retryable, message)`, as the example does for `not_found`, `auth` and `busy`. `SandboxSpec` has no secret field, so `create` never receives one.

### 4. Declare Settings fields

Each `SandboxProviderSettingField` is `{ key, label, kind, options?, min?, max?, help? }` where `kind` is `'string' | 'number' | 'boolean' | 'select' | 'secret'`.

```ts title="examples/plugins/sandbox-provider/src/index.ts"
export const LOCAL_SETTINGS: SandboxProviderSettingField[] = [
  { key: 'endpoint', label: 'Sandbox server URL', kind: 'string' },
  { key: 'token', label: 'API token', kind: 'secret' },
  { key: 'timeoutSeconds', label: 'Request timeout (seconds)', kind: 'number', min: 1, max: 300 },
  { key: 'claimMemory', label: 'Claim memory hibernate (demo)', kind: 'boolean' },
];
```

Settings stores each value at `execution.sandbox.providers.<pluginId>/<name>.<key>` and renders the fields with the same renderer as built-in providers. The factory reads them:

```ts title="examples/plugins/sandbox-provider/src/index.ts"
export const TOKEN_REF = 'execution/sandbox-example/local/token';

export const localSandboxFactory: SandboxProviderFactory = async ({ config, secrets }) => {
  const timeout = Number(config.timeoutSeconds ?? '30');
  const token = await secrets.get(TOKEN_REF);
  // …
};
```

| Value | Where it arrives | Enforcer |
|---|---|---|
| Non-secret, valid | `ctx.config[key]` | `pluginSandboxProviderConfig` (`packages/config/src/builders/sandbox-plugin.ts`) |
| `secret` | Vaulted at `execution/<pluginId>/<name>/<key>`, read with `ctx.secrets.get(ref)` | `setPluginProvider` (`apps/web-api/src/services/config/sandbox.ts`) |
| Out of `min`/`max`/`options` | Rejected when saved | Same two functions, server-side |
| Key you did not declare | Shown as an "unclaimed" notice; never reaches the factory | `pluginSandboxProviderConfig` |

### 5. Declare pricing

```ts title="examples/plugins/sandbox-provider/src/index.ts"
export const LOCAL_PRICING: SandboxProviderPricing = {
  vcpuSecondUsd: 0.00001,
  gibSecondUsd: 0.000002,
  source: 'example plugin (no real vendor)',
  asOf: '2026-11-29',
};
```

Both rates must be finite and between 0 and 10 USD per second (`MAX_SANDBOX_RATE_USD`). Settings and `ethos doctor` show the rate as plugin-declared. Without `pricing`, `estimateComputeCost` (`packages/pricing/src/compute.ts`) prices the provider `basis: 'unknown'` at $0, so the workspace cost cap cannot see its spend.

### 6. Keep capabilities honest

Ethos checks your claims. `probeProvider` and `probeOnce` (`extensions/execution-sandbox/src/probe.ts`, wired by `packages/wiring/src/sandbox-provider-build.ts`) run on every plugin provider once per (provider, package version, declared capabilities): a setting that changes a claim re-probes. The probe creates one throwaway box tagged `ethos.probe=1` and checks:

| Claim | Check | If it fails |
|---|---|---|
| `stdin` | `cat` must echo its piped input | `stdin: false` |
| `egress` | `curl` to a blocked host; a box without `curl` counts as unenforced | Hostname egress becomes `onoff`; any other egress becomes `none` |
| `hibernate` | A marker file must survive hibernate and restore. A `memory` claim also needs a `sleep 9999 &` process to survive | A lost file becomes `none`; a lost process under `memory` becomes `filesystem` |

Results are stored in the `provider_probes` table of `sandboxes.db`. A provider whose probe cannot create or run a box is not offered (`sandboxRefused.reason: 'probe-failed'`).

The example's `claimMemory` setting over-claims on purpose. `unit.test.ts` ("an over-claiming setting (claimMemory) is downgraded by the startup probe") pins the finding `hibernate: memory -> filesystem`.

### 7. Get the operator to trust it

Until the operator adds the canonical plugin id to `execution.sandbox.trustedPlugins` (Settings, Execution, Sandbox, Trusted plugins), Ethos refuses the provider with `sandboxRefused.reason: 'untrusted-plugin'`.

`guardedSandboxProviderRegistry` (`packages/wiring/src/sandbox-trust-gate.ts`) enforces this, pinned by `packages/wiring/src/__tests__/sandbox-trust-gate.test.ts`. Registration always succeeds, and an untrusted provider is never built, probed or run. A plugin loaded with `plugins.isolation: host` cannot register a provider.

### 8. Test with the contract kit

`runSandboxProviderConformance` from `@ethosagent/execution-sandbox/conformance` runs the behavioural suite against your factory. It imports only `@ethosagent/types`, vitest and its own package, pinned by `extensions/execution-sandbox/src/__tests__/conformance-standalone.test.ts`.

```ts title="examples/plugins/sandbox-provider/src/__tests__/conformance.test.ts"
runSandboxProviderConformance(
  () => createLocalSandboxProvider({ endpoint: server?.url ?? '', token: 'kit-token' }),
  { live: false },
  'sandbox-example/local conformance',
);
```

`live: false` skips the cases that need a real network. Against a real vendor, set `live: true` and pass an `egressProbe`. If your provider has the fake's `curl`, pass `fakeNetwork: true` to run `restore-applies-changed-egress` without `live`. A case's `ConformanceCase.when(caps, provider?)` also sees the provider, so a case skips itself when an optional method is absent. Three cases (`extensions/execution-sandbox/src/conformance-closeout.ts`) check what you declare: `snapshot-delete-idempotent` (a second `deleteSnapshot` resolves; a create from the deleted ref fails with `snapshot_expired` or `not_found`), `egress-deny-honest` (no plan is `honoured` for a deny your `egressDeny` cannot express) and `restore-applies-changed-egress` (a restore with a new allowlist opens the new host and closes the old, or refuses with `unsupported`). Negative controls: `conformance-closeout-negative.test.ts`.

## Verify

```bash
pnpm vitest run examples/plugins/sandbox-provider
```

Expected: the `unit` and `conformance` files pass. To see it in a running install, copy the plugin to `~/.ethos/plugins/sandbox-example/`, add `sandbox-example` to `execution.sandbox.trustedPlugins`, then run `ethos doctor`. The provider appears with its rate marked plugin-declared.

## Troubleshoot

| Symptom | Cause and fix |
|---|---|
| `sandboxRefused.reason: 'untrusted-plugin'` | Add the canonical plugin id (the part before `/` in the provider name) to `execution.sandbox.trustedPlugins`. A raw id such as `Acme.IO_co` is refused with a warning that names its canonical form. |
| Registration fails with `has no canonical form` | The raw plugin id has no letter or digit. Rename the install directory or set `ethos.id`. |
| `sandboxRefused.reason: 'probe-failed'` | The probe could not create or run a box. Check the endpoint and token. |
| A capability reads lower than you declared | The probe downgraded it. Fix the claim or the adapter; a new package version or a changed claim re-probes at the next start. |
| A setting never reaches the factory | It is not in `settings`. Declare it. |
| Cost shows `unknown` | Add `pricing`. |
| An `open` egress plan is reported `honoured: false` | See Egress rules. |

## Egress rules

- **`egressDeny`**: an optional capability saying what you can **deny** (`'none' | 'cidr' | 'domain' | 'cidr+domain'`). Absent, it reads as `egress`. Declare `cidr` if your vendor takes CIDR deny rules but no hostname ones. `egressPlan` (`extensions/execution-sandbox/src/egress.ts`) then runs a hostname deny blocked, `honoured: false`; the probe clamps it to `egress` (`effectiveCapabilities`, `probe.ts`).
- **Rule E1, refuse and never narrow**: a plan you cannot send exactly must throw `SandboxProviderError('unsupported', false, <entry and provider>)` before a box exists, or on restore before any command. Never run it wider or narrower than asked. The built-in mappers do this (`extensions/execution-e2b/src/map.ts`, `-modal`, `-daytona`; `map.test.ts` in each).
- **`deleteSnapshot(ref)`** must be idempotent: an unknown or deleted ref resolves. Offer it only with `snapshot: true`. The reapers and `forgetSeedSnapshot` call it; `snapshot-delete-idempotent` checks it.
- **`egress: 'none'`**: the manager refuses every box unless the operator sets `execution.sandbox.providers.<name>.acceptUnfilteredEgress: true`, at create and at the startup probe (`withEgressGuard`, `extensions/execution-sandbox/src/egress-guard.ts`; `egress-guard.test.ts`).
- An `open` plan on an `onoff` or `domain` provider is `honoured: false` and blocked, because it cannot deny the metadata floor CIDRs (`egress.test.ts`, "row 3b"). Declare `cidr` or `cidr+domain` if you can.

## Limitations

- A provider's isolation is the provider's. Ethos decides what it asks of a box and what it refuses to send; it cannot strengthen a vendor's containment.
- After a hostname-egress downgrade, the probe does not prove that block-all works.
- The example's server (`src/local-server.ts`) is not a sandbox. It has no isolation, interprets a handful of commands and runs nothing on the host.

## See also

- [Why is a sandbox provider a new contract type?](../explanation/sandbox-provider-governance.md)
- [Write an LLM provider plugin](write-an-llm-provider-plugin.md)
- [Source: sandbox-provider.ts](../../../../packages/types/src/sandbox-provider.ts)
