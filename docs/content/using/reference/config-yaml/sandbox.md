---
title: "config.yaml: cloud sandbox keys"
description: "config.yaml execution.remote and execution.sandbox.* keys for cloud sandbox providers."
kind: reference
audience: user
updated: 2026-11-29
---

## Synopsis {#synopsis}

Keys that choose a cloud sandbox provider and its policy. Part of the [config.yaml reference](../config-yaml.md). The ssh and docker execution keys are in [config.yaml: execution, display, retention and notifications](runtime-and-retention.md).

## execution.sandbox.\* {#execution-sandbox}

Type: dotted group · Default: `execution.remote: ssh`, so no personality runs in a cloud sandbox

A value outside its range is clamped to the nearest bound and a malformed value is ignored. Both give a config warning, never a boot failure. An unknown `execution.sandbox.*` key is reported as having no effect.

| Field | Type | Default | Description |
|---|---|---|---|
| `execution.remote` | `ssh` \| `sandbox` | `ssh` | Where a personality that declares a remote posture runs. |
| `execution.sandbox.provider` | string | unset | The deployment default provider, such as `e2b`, or `<pluginId>/<name>` for a plugin provider. |
| `execution.sandbox.for.<personalityId>` | string | unset | Provider for one personality. It overrides the default. |
| `execution.sandbox.idleMinutes` | integer | `5` | Minutes idle before a box is hibernated, 2 to 120. Read live. |
| `execution.sandbox.backstopExtraMinutes` | integer | `5` | Minutes added to the idle time for the provider-side backstop, 1 to 60. Read live. |
| `execution.sandbox.retainHours` | integer | `24` | Hours a finished workspace is kept, 0 to 8760. 0 destroys it at once. Read live. |
| `execution.sandbox.snapshotTtlHours` | integer | `retainHours` x 7 | Hours a seed snapshot is reused, 1 to 8760. Read live, at the next capture. E2B snapshots never expire on E2B's side: after this, Ethos stops reusing one but cannot delete it. |
| `execution.sandbox.maxCostUsd` | number > 0 | unset | Compute cost cap per workspace. Past it the box is hibernated and refuses commands. Read live. |
| `execution.sandbox.egress.allow` | comma list | unset | Operator ceiling on network egress: hostnames or `*.suffix`. A personality's allowlist is narrowed to it, never widened. |
| `execution.sandbox.region` | string | unset | Region to pin boxes to. A provider that cannot pin a region refuses to start while this is set. |
| `execution.sandbox.template` | string | unset | Image or template boxes start from. |
| `execution.sandbox.cpu` | integer | `2` | Cores per box, 1 to 8. |
| `execution.sandbox.memoryMb` | integer | `4096` | Memory per box in MB, 512 to 65536. |
| `execution.sandbox.workloads` | comma list | `goals,evals,jobs,chat` | Which work runs in the sandbox. Other work runs on the personality's normal backend. |
| `execution.sandbox.seed.git.url` | string | unset | Repository cloned into each new workspace: `https://` (no credentials in the URL), `ssh://` or `user@host:path`. |
| `execution.sandbox.seed.git.ref` | string | `main` | Branch, tag or 40-hex commit. |
| `execution.sandbox.seed.git.depth` | integer | `1` | Clone depth, 1 to 1000. |
| `execution.sandbox.seed.git.tokenSecret` | secret reference | unset | `${secrets:execution/sandbox/git_token}`. Reaches the box only in the clone command's env. |
| `execution.sandbox.seed.reuseSnapshot` | boolean | `true` | Start a workspace at a known commit from its seed snapshot instead of cloning. Ignored by a provider without snapshots. |
| `execution.sandbox.env.<NAME>` | secret reference | unset | A variable injected into each command, never into the box when it is created. `<NAME>` is `UPPER_SNAKE_CASE`. The value is always `${secrets:execution/sandbox/env/<NAME>}`. |
| `execution.sandbox.proxy.<NAME>.*` | dotted group | unset | Inject the `env.<NAME>` secret as a header outside the box, for listed hosts only. See [config.yaml: sandbox credential proxy keys](sandbox-proxy.md). |
| `execution.sandbox.trustedPlugins` | comma list | unset | Canonical plugin ids whose `<pluginId>/<name>` providers may run. Unset or empty trusts no plugin. Built-in providers are always allowed. |
| `execution.trustedExecutionPlugins` | comma list | unset | Canonical plugin ids whose `<pluginId>/<name>` execution backends may resolve. Unset or empty trusts no plugin. The built-in `local`, `docker` and `ssh` are always allowed. |

```yaml
execution.remote: sandbox
execution.sandbox.provider: e2b
execution.sandbox.idleMinutes: 10
execution.sandbox.egress.allow: github.com,*.npmjs.org
execution.sandbox.env.GITHUB_TOKEN: ${secrets:execution/sandbox/env/GITHUB_TOKEN}
```

Notes:

- The policy keys (`idleMinutes`, `backstopExtraMinutes`, `retainHours`, `snapshotTtlHours`, `maxCostUsd`) are live: a save applies within one 60 s idle-reaper tick, and `retainHours` at the next goal end. `createSandboxPolicySource` in [packages/wiring/src/sandbox-policy.ts](https://github.com/ethosagent/ethos/blob/main/packages/wiring/src/sandbox-policy.ts) re-reads config.yaml when its mtime moves; pinned by `sandbox-policy.test.ts`. Every other key applies after a gateway restart.
- Wave 0 routes goal workspaces only. See [Run goals in a cloud sandbox](../../how-to/sandboxes.md).
- A plain value for an `env` key is refused at startup. Settings, Execution, sandbox writes the secret to the vault and keeps only the reference in config.yaml.
- Provider credentials follow the same rule and live at `execution/<provider>/<field>` in the vault. The per-provider keys `execution.sandbox.providers.<name>.*` are in [config.yaml: sandbox provider keys](sandbox-providers.md).
- The same keys appear in Settings, Execution, sandbox. The per-personality provider is on the personality's Execution tab.
- Both trust lists take canonical plugin ids only: lowercase letters, digits and `-`, as `canonicalPluginId` (`packages/types/src/plugin-id.ts`) produces from the plugin's raw id. An entry such as `Acme.IO_co` is ignored with a warning that names its canonical form, `acme-io-co`; Settings refuses it with the same words. The gates are `guardedSandboxProviderRegistry` (`packages/wiring/src/sandbox-trust-gate.ts`) and `guardedExecutionRegistry` (`packages/wiring/src/execution-trust-gate.ts`), pinned by `sandbox-trust-gate.test.ts` and `execution-trust-gate.test.ts`. `ethos doctor` lists each plugin execution backend as trusted or refused.
- Source: `buildSandbox` and `SANDBOX_DEFAULTS` in [packages/config/src/builders/sandbox.ts](https://github.com/ethosagent/ethos/blob/main/packages/config/src/builders/sandbox.ts).

## See also {#see-also}

- [config.yaml reference](../config-yaml.md): the index of every section and its page.
- [config.yaml: sandbox provider keys](sandbox-providers.md): the per-provider keys and egress outcomes.
- [Run goals in a cloud sandbox](../../how-to/sandboxes.md): the how-to.
- [Sandbox composition reference](../../../building/reference/sandbox-config.md): where each key is read.
