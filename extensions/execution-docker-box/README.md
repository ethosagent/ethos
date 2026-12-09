# @ethosagent/execution-docker-box

## Purpose

Run a personality's tools in a persistent box on the owner's own Docker daemon (Docker Desktop on a laptop). It is the `docker` sandbox provider: `execution.sandbox.provider: docker`.

It is a thin `SandboxProvider` (packages/types/src/sandbox-provider.ts) over the `docker` CLI. It creates, runs in, stops, starts and removes containers. Lifecycle policy, the ledger, the reapers and per-exec secrets live in `@ethosagent/execution-sandbox`, whose `SandboxLifecycleManager` is the only caller of these methods (`extensions/execution-sandbox/src/__tests__/single-owner.test.ts`).

It is not `@ethosagent/sandbox-docker` (a one-shot `docker run --rm` wrapper for evals) and not `@ethosagent/execution-docker` (a per-command `ExecutionBackend`). Neither keeps a box between calls, and `sandbox-docker`'s spawn path is built for one-shot output, so this package has its own runner (`src/cli.ts`).

## Public surface

| Export | Kind | One line |
|---|---|---|
| `createDockerBoxSandboxProvider` | `SandboxProviderFactory` | What `BUILTIN_SANDBOX_PROVIDERS.docker` registers. Needs no credential and no config key. |
| `createDockerBoxProvider(ctx, deps?)` | function | The provider; `deps.run` replaces the process runner, `deps.requireDigest` refuses an image not pinned by digest. |
| `DOCKER_BOX_CAPABILITIES` | constant | The declared `SandboxCapabilities`. |
| `DOCKER_BOX_LIVE_VERIFIED` | constant | `false`: see Testing. |
| `createDockerRun`, `hostEnvFor`, `DockerRunError` | function, function, class | The spawn seam and its host-env allow-list. |

## Shape of a box

One container named `ethos-box-<32 hex>`, started with `sleep infinity` under `--init`, labelled `ethos.sandbox=managed` plus the spec's tags. The image is `execution.sandbox.template`, else `docker.io/library/node:24-bookworm` (git and node; the image needs `sh`, `sleep`, `cat`, and `tr` and `grep` for the timeout kill). The box's writable layer is the workspace at `/workspace`; it survives a stop and start and is deleted with the container.

| Method | argv (after `docker`) |
|---|---|
| `isAvailable` | `info --format {{.ServerVersion}}` (empty output counts as down) |
| `create` | `run -d --init --name N --label ethos.sandbox=managed --label k=v ... --network none\|bridge --memory Xm --memory-swap Xm --cpus C --pids-limit 512 --cap-drop ALL --security-opt no-new-privileges --entrypoint sleep -- IMAGE infinity`, then `exec N mkdir -p /workspace` |
| `exec` | `exec [-i] -w CWD -e ETHOS_EXEC_ID=ID [-e K=V ...] N sh -c CMD`; on timeout or abort the client is killed, then `exec N sh -c <kill by ETHOS_EXEC_ID> sh ID` |
| `hibernate` | `stop -t 10 N`; performed mode is always `filesystem` |
| `restore` | `start N`; `processesPreserved: false` |
| `status` | `inspect --format {{.State.Status}}\|{{index .Config.Labels "ethos.sandbox"}} N` |
| `list` | `ps -a -q --no-trunc --filter label=ethos.sandbox=managed --filter label=k=v ...`, then `inspect --format {{json .}} IDS` |
| `readFile` | `exec N cat -- PATH` |
| `writeFile` | `exec -i N sh -c 'mkdir -p -- "$(dirname -- "$1")" && cat > "$1"' sh PATH`, bytes on stdin |
| `destroy` | `inspect` (label check), then `rm -f -v N`; a missing box is a success |

## Declared capabilities

| Capability | Value | Why |
|---|---|---|
| `hibernate`, `resumeIdentity` | `filesystem`, `same` | `docker stop` keeps the layer; `start` keeps the name. Processes are lost. |
| `egress`, `egressLive` | `onoff`, `false` | `--network none` or the bridge, fixed at create. |
| `stdin` | `true` | `docker exec -i`. |
| `snapshot`, `fork`, `ports`, `gpu`, `credentialProxy` | `false`, `false`, `none`, `false`, `false` | Not implemented. A published port or an image commit would need its own review. |
| `regions`, `selfHosted`, `idleBackstop`, `maxSessionMs` | `unpinnable`, `true`, `none`, `null` | A local daemon. |

## Seam

Archcheck layer `extensions`; imports `@ethosagent/types`, `@ethosagent/execution-sandbox` and `zod`. Enforcers, all in `__tests__/provider.test.ts` unless noted:

- No host mount, no docker socket, no `--privileged`, `--cap-add`, `--pid`, `--ipc`, `--device`: "never mounts anything ...". `SandboxSpec` has no mount field, so none can be asked for.
- `--cap-drop ALL` with nothing added back: "drops every capability". A root process in the box cannot `chown`, `setuid` or override file permissions it does not own; `apt` as a different user will fail.
- `no-new-privileges`, memory with equal swap, cpu, pids 512: the cases of that name.
- Egress `block` is `--network none`. The bridge is only for the owner opt-in plan `ownerOpenEgress()` (G-MSN-WSNET, ADR 0017), which the provider sets itself when its `ownerOpenNetwork` dep answers true for the box; wiring answers true only for a mission goal box whose charter does not say `workspace.network: none` and that no egress ceiling or empty personality allow list restricts (a restore asks again and refuses a bridged box that is now closed: `__tests__/restore-network.test.ts`), and the metadata floor is NOT enforced there. Any other `open` plan, `allowHosts`, `allowCidrs` and any `deny` entry are refused with `unsupported`, never widened: "maps egress ...", "refuses egress ...", "refuses an open plan ...", `__tests__/workspace-network.test.ts`.
- Every argv is an array handed to `spawn` with no shell; a caller string is one argv word, and the written file's path is a positional parameter of a fixed script: "passes cwd, per-call env and stdin ...", "writeFile ... never in the script". Refusals (ids, tags, images, cpu, memory, cwd, env, paths, NUL and newline bytes): `__tests__/abuse.test.ts`.
- Only `ethos-box-<32 hex>` names are accepted, and only containers labelled `ethos.sandbox=managed` are exec'd in, stopped, started, listed or removed: "refuses a box that is not ours", "destroy refuses a container that carries no Ethos label", "drops a row that lacks ...". `list` re-filters what the daemon returns, since the orphan reaper destroys what it gets.
- The docker CLI sees only `PATH`, `HOME` and `DOCKER_*` from the host env: `__tests__/cli.test.ts`.
- A stopped daemon is `unavailable` and retryable: "maps a stopped daemon ...".

Limitations:

- `requireDigest` is a constructor dep; no config key sets it yet, so the registered provider accepts a tag.
- Per-exec env values are argv words (`-e K=V`), visible to `ps` on this host while the call runs. They are never in the container's config. The alternative, `-e K` with the value in the CLI's env, would let an agent-supplied name such as `DOCKER_HOST` or `LD_PRELOAD` steer the host process.
- A timeout or abort kills the in-box processes best effort, by `ETHOS_EXEC_ID` in `/proc/*/environ`; an image without `tr` or `grep` leaves them running until the box is stopped.
- A box with `egress: block` has no network, so a git seed over the network fails. `open` gives the box full outbound access, including the host network's reachable addresses and cloud metadata if the host has them.
- A seed from a bare repository on the host (for example `~/ethos-test/auth-flow.git`) is not reachable: there is no host mount and no `docker cp` of host paths. It needs an owner decision (see the report that accompanied this package).
- There is no disk quota: `docker run --storage-opt size=...` is not supported on Docker Desktop (and needs a specific storage driver elsewhere), so `create` sets none, and a box can fill the daemon's disk. Memory, swap, CPUs and process count are capped (see `create` above); disk is not.
- Output of an exec is streamed to the caller through `onStdout` without a byte limit in this package (the provider contract, `ProviderExecOpts` in `packages/types/src/sandbox-provider.ts`, has no output-size option); a caller that must bound memory aborts the exec with `signal` once it has read enough (`inBox` in `packages/wiring/src/mission-docker-host.ts` does, `mission-box-cap.test.ts`).
- The default image runs as root and the image user must be able to create `/workspace`; a non-root image fails create and the container is removed.
- Containers keep running after a host reboot only if Docker restarts them; the policy is `no`, so a rebooted box reports `hibernated` and restores with `docker start`.

## Testing

```sh
pnpm vitest run extensions/execution-docker-box --reporter=dot
```

`provider.test.ts`, `abuse.test.ts` and `cli.test.ts` need no daemon. `provider.docker.test.ts` runs the contract kit and a hardening check against a live daemon, and skips (it does not fail) when `docker info` fails or the image is not already local; it never pulls. Set `ETHOS_TEST_DOCKER_IMAGE` (default `alpine:3`).

`DOCKER_BOX_LIVE_VERIFIED` stays `false` until a maintainer has seen `provider.docker.test.ts` pass on a real daemon.
