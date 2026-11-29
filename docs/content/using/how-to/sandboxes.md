---
title: Run goals in a cloud sandbox
description: Route a personality's goal workspaces to a cloud sandbox provider, keep them across restarts, and know what the sandbox does and does not protect.
kind: how-to
audience: user
slug: sandboxes
time: 10 min
updated: 2026-11-29
---

A goal that runs for an hour should not run on your laptop. With a cloud sandbox, every command a goal runs lands in one box at a sandbox provider, the box sleeps when the goal waits, and it wakes with its files when the goal resumes, even after Ethos restarts. Wave 0 ships no real provider yet: you rehearse the whole flow with the built-in `fake` provider, which keeps its boxes in memory and never touches your machine.

## Task

Send one [personality](../../getting-started/glossary.md#personality)'s (a directory of files that decides the agent's tools, memory and model) goal commands to a cloud sandbox.

## Result

Every attempt of a goal on that personality runs in one workspace, `goal:<goal-id>`. The box hibernates when the goal parks, survives a restart with the same provider id, and is destroyed `retainHours` after the goal ends.

## Prereqs

- A personality whose `toolset.yaml` lists `terminal` (this page uses `engineer`).
- For the rehearsal: `ETHOS_SANDBOX_FAKE=1` in the environment of every Ethos process (CLI, gateway, `ethos serve`). Without it the `fake` provider does not exist.

## 1. Pick the provider for the personality

Add to `~/.ethos/config.yaml`:

```yaml
execution.sandbox.provider: fake
execution.sandbox.for.engineer: fake
```

`for.<personality-id>` routes that personality. A personality that declares `execution: remote` routes to `execution.sandbox.provider` instead when you also set `execution.remote: sandbox`. Every key is in the [config.yaml sandbox reference](../reference/config-yaml/sandbox.md#execution-sandbox).

## 2. Bind secrets the commands need (optional)

Set a variable from the vault, never as plain text:

```
ethos secrets set execution/sandbox/env/GITHUB_TOKEN <your-token>
```

```yaml
execution.sandbox.env.GITHUB_TOKEN: ${secrets:execution/sandbox/env/GITHUB_TOKEN}
```

The value reaches each command and nothing else; the box never sees it at creation. Names that would change what the box runs, such as `PATH`, `LD_PRELOAD`, `NODE_OPTIONS` or anything starting `ETHOS_`, are refused.

## 3. Restart and run a goal

Routing keys apply when the agent loop is built, so restart the process:

```
ETHOS_SANDBOX_FAKE=1 pnpm dev
```

Switch to `engineer` and run a goal, for example `/goal write hi into a.txt then print it`. Both attempts and every child the goal delegates to use the same workspace.

## Verify

```
ETHOS_SANDBOX_FAKE=1 ethos sandbox ls
```

```text
key                    provider  state       ...
goal:<goal-id>         fake      hibernated  ...
```

Restart Ethos and run `ethos sandbox show goal:<goal-id>`: the provider id is unchanged. `ethos sandbox reap --dry-run` lists nothing orphaned. `ethos doctor` shows a sandbox section that says the dev provider is active.

## What the sandbox guarantees

| Guarantee | Enforced by |
|---|---|
| A sandbox posture runs in the provider's box or its exec tools refuse; it never falls back to your machine, whatever the constitution permits. | The sandbox arm of `resolveExecutionPosture` (`packages/wiring/src/resolve-execution-posture.ts`); pinned by `sandbox-posture.test.ts`. |
| Background processes (`process_*`) refuse on a sandbox posture. | `processSandboxUnsupported` in `packages/wiring/src/compose-tools.ts`; pinned by `compose-sandbox.test.ts`. |
| A secret never reaches the box at creation; each command gets it, and its output shows `‹secret:NAME›` in its place. | `SandboxSpec` has no env field (`packages/types/src/sandbox-provider.ts`); `SandboxExecutionBackend.resolveBindings` and `createInjectedScrubber` (`extensions/execution-sandbox/src/backend.ts`); pinned by `compose-sandbox.test.ts`. |
| The loaded config holds only `${secrets:…}` references, never the secret. | `resolveConfigSecrets` skips `executionSandbox.env`; pinned by `config-execution-sandbox.test.ts` ("keeps env references unresolved"). |
| A missing secret refuses that command and names the reference. | `SandboxSecretMissingError` (`extensions/execution-sandbox/src/errors.ts`); pinned by `compose-sandbox.test.ts`. |
| Stopping Ethos hibernates boxes and destroys none. | `SandboxExecutionBackend.dispose`; pinned by `sandbox-dispose.test.ts`. |
| A goal's box that vanished is reported lost, never recreated empty. | `SandboxLifecycleManager` (`extensions/execution-sandbox/src/manager.ts`); pinned by `manager-lost.test.ts`. |
| The `fake` exists only under `ETHOS_SANDBOX_FAKE=1`. | `devSandboxProvidersFromEnv` (`packages/wiring/src/compose-sandbox.ts`); pinned by `sandbox-fake-gate.test.ts`. |
| `idleMinutes`, `backstopExtraMinutes`, `retainHours` and `maxCostUsd` apply without a restart. | `createSandboxPolicySource` (`packages/wiring/src/sandbox-policy.ts`); pinned by `sandbox-policy.test.ts`. |

## Limits

- `execution.sandbox.workloads` (default `goals, evals, jobs, chat`) picks which work runs in the sandbox. Unlisted work runs on the personality's normal sandboxed backend (docker or ssh); if that would run on this machine or is refused, the command is refused (`SANDBOX_NORMAL_REFUSAL`, `packages/wiring/src/sandbox-workload-router.ts`).
- File tools (`read_file`, `write_file` and the rest) stay on this machine; only `terminal`, `run_code`, `run_tests` and `lint` run in the sandbox. The model is told so in its prompt (`sandboxNoteInjector`, `packages/wiring/src/sandbox-prompt-note.ts`).
- E2B seed snapshots never expire on E2B's side. Ethos stops reusing one after `snapshotTtlHours` but cannot delete it; remove old ones in the E2B dashboard. `ethos doctor` shows the count.
- Children a goal delegates share its workspace. Create, hibernate, restore and destroy on one workspace are serialised (`KeyLanes.serial`, `extensions/execution-sandbox/src/key-lanes.ts`), but the children's commands run at the same time in the same box and can overwrite each other's files.
- A command can write a secret it received into a file. A filesystem hibernate then keeps that file in the snapshot.
- A cloud sandbox's isolation is the provider's, not Ethos's. Ethos picks the box and its egress plan; it does not audit how the provider isolates boxes.
- `snapshotTtlHours` has no effect until git seeding ships.

## Troubleshoot

| Symptom | Fix |
|---|---|
| `sandbox provider 'fake' is not registered on this deployment` | Set `ETHOS_SANDBOX_FAKE=1` for the process and restart. |
| `no execution.sandbox.provider is set` | The personality declares `execution: remote` with `execution.remote: sandbox`. Set `execution.sandbox.provider`. |
| `cannot pin execution.sandbox.region` | The provider cannot pin regions. Remove `execution.sandbox.region`. |
| `execution.sandbox.env.<NAME> must be a ${secrets:…} reference` | Store the value with `ethos secrets set` and use the reference. |
| `process tools are not routed to a cloud sandbox in v1` | Expected. Run the work in the foreground with `terminal`. |
| A chat command is refused with "runs goal workspaces only" | Expected in Wave 0. Run it as a goal, or give the personality a docker posture. |
