# ADR 0017 — A mission's docker box is open to the network by default, and the owner can close it

## Status

Accepted, 2026-12-08, by the owner. It adds no law and edits no frozen schema: `MissionCharter.workspace.network` is an optional field, and the sandbox provider contract (`SandboxProvider`, `SandboxCapabilities`, `EgressPlan`) is unchanged. The register row [G-MSN-WSNET](../content/security/security-boundary/mission-guarantees-repo.md#g-msn-wsnet) publishes the guarantee.

## Context

Docker boxes declare `egress: 'onoff'`, which cannot deny a CIDR. `egressPlan` therefore refuses every open plan on docker ("cannot deny the cloud metadata floor") and the provider runs `--network none`. A mission's coder could never run `npm install` or `pip install`.

Three ways out were weighed. A package proxy (an allowlisted registry mirror) keeps the metadata floor but is a new service to run and configure. A pre-built image with the dependencies baked in keeps the box closed but fails for every project that is not in the image. An owner opt-in open network is one field and works for any project. The owner chose the open network, knowing the box can then reach anything, the cloud metadata address included, and that this is fine on a laptop and risky on a cloud VM. The owner then made it the default.

## Decision

1. **One optional charter field.** `workspace.network: none | open`. Absent reads as `open` (`workspaceNetworkOf`, `extensions/mission-runner/src/charter.ts`); `none` is the opt-out and keeps `--network none`. Docker provider only.
2. **Only loosening is owner-only.** `changedOwnerOnlyFields` counts `none` to `open` as an owner-only change. A chat or model actor may draft a charter with the field absent (a new box is open, by the owner's default), set `none` or keep it, but cannot reopen a closed box. This is the reverse of `workspace.folder`, which is owner-only in both directions.
3. **One named override, in the sandbox kernel.** `ownerOpenEgress()` (`extensions/execution-sandbox/src/egress.ts`) is an `open` plan with no deny and `honoured: false`. `egressPlan` never returns it, so no personality policy or ceiling reaches it (and, the other way round, an explicit restriction beats the open default: see 4), and its refusal of an open plan on docker is untouched. `networkFor` (`extensions/execution-docker-box/src/args.ts`) maps only that plan to the bridge; any other open plan is refused, which tightens the old rule that mapped any open plan without deny entries to the bridge.
4. **Explicit restrictions win over the open default.** The box is closed when the operator's egress ceiling `execution.sandbox.egress.allow` is configured and does not include `*`, or when the mission personality's `safety.network.allow` is an explicit empty array, whatever the charter says (`networkRestrictionOf`, `packages/wiring/src/mission-workspace-network.ts`). A silent personality and an unset ceiling restrict nothing: that is the default the owner chose. The preflight row `workspace_network` and the status line (`Network: none (restricted by ...)`) say so.
5. **The decision is made when the box is created, and again when it is restored.** The docker provider takes a dependency, `ownerOpenNetwork(spec)`, beside `workspaceMount`. It is not a new `SandboxSpec` field, so the frozen provider contract is not touched. Wiring answers it (`createNetworkOpenFor`, `packages/wiring/src/mission-workspace-network.ts`) from the mission's current charter, true only for a `goal:<id>` box whose goal's origin is that mission. Chat turns, jobs, goals of no mission and other missions' boxes get false, and so do other providers, which never receive the dependency. A restore asks again (`restore`, `extensions/execution-docker-box/src/index.ts`): a bridged box whose answer is now false is refused, so the normal path recreates it closed. A throwing charter, goal-key or restriction lookup is closed.
6. **The deploy check tells the truth.** `boxEgressBlockedOf` (`packages/wiring/src/mission-docker-host.ts`) reports an open docker box as not blocked, so a local deploy keeps the default compose network. It uses the same decision as the box (`missionNetworkOpen`).
7. **Surfaces.** The preflight adds `workspace_network_open` (a warning for the effective `open`, the default included) and `workspace_network` (a warning for an explicit `none`, or an open charter closed by a restriction: installs fail). The status line ends with `Network: open (default)`, `Network: open`, `Network: none` or `Network: none (restricted by ...)`. The CLI and the web share the labels and the charter field list.

## Consequences

- An open box can reach the cloud metadata address and any other host. On a cloud VM that can leak the instance credentials, so set `workspace.network: none` there, or block the address at the host firewall. The preflight says so every time.
- Anything running in the box can send out what it can read there, including the checkout and any env passed to an exec. The grant gate still governs what the agent's tools may do; it does not filter the box's own sockets.
- A change takes effect when the box next starts: a running box keeps its network until it stops. A restore re-asks and refuses a bridged box that is now closed (the box is then recreated closed); a closed box is never opened by a restore, only a new box is. A charter that cannot be read closes the box.
- Loosening `none` to `open` (or to absent) is a widening: the owner confirms it with the diff (`describeWidening`).
- Limitation: the local deploy reads the charter and the restrictions, not the box's actual network, so a running box that was opened before a restriction was added can still be reported as open until it restarts.
- Limitation: the goal-box decision keys on the `goal:<id>` workspace key string and the goal's origin marker (`mission:<id>`); both are strings set by the host, not signed, so code that can forge either already runs inside the host.
- Existing missions with no `workspace.network` become open for new boxes. That is the owner's choice and is why the warning is standing, not a failure.
- The package proxy stays the future default, once there is a registry mirror to point it at; at that point `open` becomes the explicit opt-in again.
