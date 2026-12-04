---
title: "config.yaml: sandbox credential proxy keys"
description: "config.yaml execution.sandbox.proxy.<NAME>.* keys: inject a bound secret as a header outside the sandbox box."
kind: reference
audience: user
updated: 2026-11-30
---

## Synopsis {#synopsis}

Keys that keep a bound secret out of the cloud sandbox box. Instead of putting `execution.sandbox.env.<NAME>` in each command's env, the provider's own egress proxy adds it as an HTTP header outside the box, for the listed hosts only. Ethos runs no proxy. Part of [config.yaml: cloud sandbox keys](sandbox.md).

## execution.sandbox.proxy.\<NAME\>.\* {#execution-sandbox-proxy}

Type: dotted group · Default: unset, so every bound secret reaches each command's env

`<NAME>` must be a bound `execution.sandbox.env.<NAME>`. An entry without that binding is ignored with a warning. Every key applies after a gateway restart.

| Field | Type | Default | Description |
|---|---|---|---|
| `execution.sandbox.proxy.<NAME>.enabled` | boolean | `false` | Inject `<NAME>` outside the box instead of into the env. |
| `execution.sandbox.proxy.<NAME>.hosts` | comma list | unset | Exact lowercase hostnames that receive the header, at most 20. `*` and `*.` patterns are refused. Required when enabled. Each host must already be allowed by the personality's egress plan: a proxy never widens egress. |
| `execution.sandbox.proxy.<NAME>.header` | string | `Authorization` | The header name, an HTTP token. Refused: `host`, `content-length`, `cookie`, `connection`, `keep-alive`, `proxy-authenticate`, `proxy-authorization`, `proxy-connection`, `te`, `trailer`, `transfer-encoding`, `upgrade`. |
| `execution.sandbox.proxy.<NAME>.prefix` | string | `Bearer ` for `Authorization`, empty for any other header | Text before the secret in the header value, at most 64 characters, no control characters. An explicit empty prefix is `""`. |

```yaml
execution.sandbox.env.GITHUB_TOKEN: ${secrets:execution/sandbox/env/GITHUB_TOKEN}
execution.sandbox.proxy.GITHUB_TOKEN.enabled: true
execution.sandbox.proxy.GITHUB_TOKEN.hosts: api.github.com
```

Notes:

- Fail closed. A bad value never drops the entry, which would put the secret back in the env. The binding is refused until it is fixed, and the sandbox backend refuses with the key named (`resolveSandboxProxy`, [packages/config/src/builders/sandbox-proxy.ts](https://github.com/ethosagent/ethos/blob/main/packages/config/src/builders/sandbox-proxy.ts); pinned by `config-sandbox-proxy.test.ts`).
- A provider that cannot proxy credentials refuses the posture with `sandboxRefused.reason: credential-proxy-unsupported`. The secret is never put in the env instead. Settings disables the switch with the reason, and `config.update` refuses to turn it on (`setSandboxProxy`, apps/web-api/src/services/config/sandbox.ts; pinned by `config-sandbox-proxy.service.test.ts`).
- Providers that declare it: `e2b` and `vercel`, not yet live-verified. `modal`, `daytona`, `agentcore` and `fly-machines` do not. The dev fake declares it when `execution.sandbox.providers.fake.credentialProxy` is `true`.
- A rotated vault value applies at the box's next create or restore. Run `ethos sandbox hibernate <key>`; the next command rebinds.
- `ethos doctor`, `ethos sandbox show` and the Sandboxes page show binding names and hosts only, never the value.

## Providers {#providers}

| Provider | Declares `credentialProxy` | Why |
|---|---|---|
| `e2b` | yes, not live-verified | Header transforms in E2B's egress proxy, HTTPS only. |
| `vercel` | yes, not live-verified | Per-domain header transforms in the network policy. |
| `modal` | no | Its outbound policy API is experimental and needs a policy at every create. |
| `daytona` | no | Its org-scoped secrets use a different model that needs a spec field. |
| `agentcore` | no | The interpreter has no outbound injection. |
| `fly-machines` | no | The Machines API has no outbound filtering or injection. |
| `fake` (dev only) | when `execution.sandbox.providers.fake.credentialProxy: true` | The local drill provider. |

## Refusals {#refusals}

| Message names | Cause | Fix |
|---|---|---|
| `credential-proxy-unsupported` | The selected provider cannot proxy credentials. | Turn the binding off, or pick `e2b` or `vercel`. |
| `host <host> is not allowed by this box's egress plan` | A listed host is outside the personality's egress. | Allow the host in the personality's `safety.network`, or remove it from `hosts`. |
| `execution.sandbox.proxy.<NAME>.hosts must name at least one host when enabled` | Enabled with no hosts. | Set `hosts`. |
| `no execution.sandbox.env.<NAME> binding to proxy` | The proxy entry has no env binding. | Bind the secret first. |

## See also {#see-also}

- [config.yaml: cloud sandbox keys](sandbox.md): the `env` binding this proxies.
- [Run goals in a cloud sandbox](../../how-to/sandboxes.md): the how-to and its limits.
- [Why does the sandbox provider contract gain a credential proxy?](../../../building/explanation/sandbox-credential-proxy-governance.md): the RFC.
