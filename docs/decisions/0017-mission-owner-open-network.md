# ADR 0017 — A mission's docker box is open to the network by default, and the owner can close it

## Status

Accepted, 2026-12-08, by the owner. It adds no law and edits no frozen schema: `MissionCharter.workspace.network` is an optional field, and the sandbox provider contract (`SandboxProvider`, `SandboxCapabilities`, `EgressPlan`) is unchanged. The register row [G-MSN-WSNET](../content/security/security-boundary/mission-guarantees-repo.md#g-msn-wsnet) publishes the guarantee.

## Context

Docker boxes declare `egress: 'onoff'`, which cannot deny a CIDR. `egressPlan` therefore refuses every open plan on docker ("cannot deny the cloud metadata floor") and the provider runs `--network none`. A mission's coder could never run `npm install` or `pip install`.

Three ways out were weighed. A package proxy (an allowlisted registry mirror) keeps the metadata floor but is a new service to run and configure. A pre-built image with the dependencies baked in keeps the box closed but fails for every project that is not in the image. An owner opt-in open network is one field and works for any project. The owner chose the open network, knowing the box can then reach anything, the cloud metadata address included, and that this is fine on a laptop and risky on a cloud VM. The owner then made it the default.

## Decision

1. **One optional charter field.** `workspace.network: none | open`. Absent reads as `open` (`workspaceNetworkOf`, `extensions/mission-runner/src/charter.ts`); `none` is the opt-out and keeps `--network none`. Docker provider only.
2. **Only loosening is owner-only.** `changedOwnerOnlyFields` counts `none` to `open` as an owner-only change. A chat or model actor may draft a charter with the field absent (a new box is open, by the owner's default), set `none` or keep it, but cannot reopen a closed box. This is the reverse of `workspace.folder`, which is owner-only in both directions.
3. **One named override, in the sandbox kernel.** `ownerOpenEgress()` (`extensions/execution-sandbox/src/egress.ts`) is an `open` plan with no deny and `honoured: false`. `egressPlan` never returns it, so no personality policy or ceiling reaches it, and its refusal of an open plan on docker is untouched. `networkFor` (`extensions/execution-docker-box/src/args.ts`) maps only that plan to the bridge; any other open plan is refused, which tightens the old rule that mapped any open plan without deny entries to the bridge.
4. **The decision is made at box creation, per box.** The docker provider takes a dependency, `ownerOpenNetwork(spec)`, beside `workspaceMount`. It is not a new `SandboxSpec` field, so the frozen provider contract is not touched. Wiring answers it (`createNetworkOpenFor`, `packages/wiring/src/mission-workspace-network.ts`) from the mission's current charter, true only for a `goal:<id>` box whose goal's origin is that mission. Chat turns, jobs, goals of no mission and other missions' boxes get false, and so do other providers, which never receive the dependency.
5. **The deploy check tells the truth.** `boxEgressBlockedOf` (`packages/wiring/src/mission-docker-host.ts`) reports an open docker box as not blocked, so a local deploy keeps the default compose network.
6. **Surfaces.** The preflight adds `workspace_network_open` (a warning for the effective `open`, the default included) and `workspace_network` (a warning for an explicit `none`: installs fail). The status line ends with `Network: open (default)`, `Network: open` or `Network: none`. The CLI and the web share the labels and the charter field list.

## Consequences

- An open box can reach the cloud metadata address and any other host. On a cloud VM that can leak the instance credentials, so set `workspace.network: none` there, or block the address at the host firewall. The preflight says so every time.
- Anything running in the box can send out what it can read there, including the checkout and any env passed to an exec. The grant gate still governs what the agent's tools may do; it does not filter the box's own sockets.
- A box keeps the network it was created with. Changing the field needs a new box; a restore does not re-ask. A charter that cannot be read at creation closes the box.
- Existing missions with no `workspace.network` become open for new boxes. That is the owner's choice and is why the warning is standing, not a failure.
- The package proxy stays the future default, once there is a registry mirror to point it at; at that point `open` becomes the explicit opt-in again.
