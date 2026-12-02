---
title: Run goals in a cloud sandbox
description: Route a personality's goal workspaces to a cloud sandbox provider, keep them across restarts, and know what the sandbox does and does not protect.
kind: how-to
audience: user
slug: sandboxes
time: 10 min
updated: 2026-11-30
---

A goal that runs for an hour should not run on your laptop. With a cloud sandbox, every command a goal runs lands in one box at a sandbox provider, the box sleeps when the goal waits, and it wakes with its files when the goal resumes, even after Ethos restarts. You rehearse the whole flow with the built-in `fake` provider, which keeps its boxes in memory and never touches your machine. To use a real one (e2b, modal, daytona, vercel, agentcore), see [Choose a sandbox provider](sandbox-providers.md).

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

To keep the secret out of the box entirely, on a provider that can proxy credentials (E2B, Vercel), let the provider add it as a header for named hosts instead:

```yaml
execution.sandbox.proxy.GITHUB_TOKEN.enabled: true
execution.sandbox.proxy.GITHUB_TOKEN.hosts: api.github.com
```

`printenv GITHUB_TOKEN` in the box then prints nothing. The hosts must already be allowed by the personality's egress. Keys: [config.yaml: sandbox credential proxy keys](../reference/config-yaml/sandbox-proxy.md).

Once a run has read any untrusted output, including a sandbox command's own output, its later commands still run in the box, but plain `execution.sandbox.env` secrets are withheld from them for the rest of that run. The result starts with `note: secrets GITHUB_TOKEN were withheld from this command because this run read untrusted output; proxied secrets still apply`. A secret a goal needs after its first command belongs behind the credential proxy.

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

## Watch and inspect a running sandbox

Each workspace keeps a short live feed of what happened in it: created, restored, hibernated, destroyed and lost, each command, and its output with bound secrets shown as `‹secret:NAME›`. `execution.sandbox.activity.bufferLines` (default 500, 50 to 5000, Settings → Execution → Sandbox) is how many lines a workspace keeps; a change applies within a minute. The feed lives in the process that runs the commands (`ethos serve` or `ethos boot`) and a restart empties it.

To let an agent look inside another workspace, add `sandbox_inspect` to its `toolset.yaml`. In a chat on the same personality as the goal:

```text
sandbox_inspect { "workspace": "goal:<goal-id>", "op": "activity" }
sandbox_inspect { "workspace": "goal:<goal-id>", "op": "cat", "path": "/workspace/repo/README.md" }
```

`op` is one of `activity`, `ls`, `cat`, `tail` and `git` (`status`, `diff` or `log`). A hibernated workspace answers from its record unless you pass `"wake": true`. To ask a running goal a question, see [Ask a running goal](ask-a-running-goal.md).

## Watch from the web UI

Open **Sandboxes** in the sidebar (Library, under Mesh) or `/sandboxes`. The page shows the same rows and numbers as `ethos sandbox ls`, the doctor sandbox section, and a **Dry-run reap** button that lists what `ethos sandbox reap --dry-run` would do. Click a key to open it:

- The detail shows every field `ethos sandbox show <key>` prints.
- **Activity** streams the workspace's feed live. Each command is shown with its output under it; stderr lines are marked. **Pause** holds new lines and counts them; **Follow** shows them.
- **Files** lists the workspace with `ls` and opens a file with `cat`, plus `git status` and `git diff --stat`. A hibernated workspace answers from its record; **Wake workspace** restores it for the read. Nothing in the page writes to the box.
- **Hibernate** and **Destroy** do what the CLI does. Destroy asks you to type the key, and a running goal's workspace also needs **Force**.
- A `goal:` workspace has an **Ask goal** box. The goal's own page has a **Sandbox** tab with the same feed and box.

The page shows every workspace on this deployment, `job:` and `eval:` included, as `ethos sandbox ls` does. The file view refuses `job:` and `eval:` workspaces, as `sandbox_inspect` does. The page needs the web sign-in: an API key cannot call `sandboxes.*` or open the activity stream. The feed exists only in the serving process, so after a restart it starts empty.

## What the sandbox guarantees

| Guarantee | Enforced by |
|---|---|
| A sandbox posture runs in the provider's box or its exec tools refuse; it never falls back to your machine, whatever the constitution permits. | The sandbox arm of `resolveExecutionPosture` (`packages/wiring/src/resolve-execution-posture.ts`); pinned by `sandbox-posture.test.ts`. |
| After a run reads untrusted output, `terminal`, `run_code` and `run_tests` keep running in the box, and its later commands get no plain env secret, only proxied ones. | `containedExecWindowExempt` (`packages/safety/injection/src/downgrade.ts`), `containedInSandbox` (`packages/wiring/src/sandbox-workload-router.ts`), `windowLifted` in `packages/core/src/agent-loop/stages/per-call-enforcement.ts`, and `runTainted` in `SandboxExecutionBackend.exec`; pinned by `downgrade-contained-exec.test.ts`, `backend-taint.test.ts` and `sandbox-downgrade.test.ts`. |
| Background processes (`process_*`) refuse on a sandbox posture. | `processSandboxUnsupported` in `packages/wiring/src/compose-tools.ts`; pinned by `compose-sandbox.test.ts`. |
| A secret never reaches the box at creation; each command gets it, and its output shows `‹secret:NAME›` in its place. | `SandboxSpec` has no env field (`packages/types/src/sandbox-provider.ts`); `SandboxExecutionBackend.resolveBindings` and `createInjectedScrubber` (`extensions/execution-sandbox/src/backend.ts`); pinned by `compose-sandbox.test.ts`. |
| The loaded config holds only `${secrets:…}` references, never the secret. | `resolveConfigSecrets` skips `executionSandbox.env`; pinned by `config-execution-sandbox.test.ts` ("keeps env references unresolved"). |
| A missing secret refuses that command and names the reference. | `SandboxSecretMissingError` (`extensions/execution-sandbox/src/errors.ts`); pinned by `compose-sandbox.test.ts`. |
| Stopping Ethos hibernates boxes and destroys none. | `SandboxExecutionBackend.dispose`; pinned by `sandbox-dispose.test.ts`. |
| A goal's box that vanished is reported lost, never recreated empty. | `SandboxLifecycleManager` (`extensions/execution-sandbox/src/manager.ts`); pinned by `manager-lost.test.ts`. |
| A proxied secret never enters the box's env or files, reaches only its listed hosts, and is refused (never put in env) on a provider that cannot proxy. | `withCredentialProxy` and `proxyHostsAllowed` (`extensions/execution-sandbox/src/credential-proxy.ts`), `SandboxBackendOptions.proxied` (`backend.ts`), reason `credential-proxy-unsupported` in `sandboxRefusal`; pinned by `credential-proxy.test.ts`, the kit case `proxy-secret-never-inside` and `sandbox-credential-proxy.test.ts`. |
| The `fake` exists only under `ETHOS_SANDBOX_FAKE=1`. | `devSandboxProvidersFromEnv` (`packages/wiring/src/compose-sandbox.ts`); pinned by `sandbox-fake-gate.test.ts`. |
| The activity feed and `sandbox_inspect` never show a bound secret, only `‹secret:NAME›`. | `createInjectedScrubber` in `SandboxExecutionBackend.exec` and `createSandboxInspector` (`extensions/execution-sandbox/src/backend.ts`, `inspect.ts`); pinned by `backend-activity.test.ts`, `inspector.test.ts` and `sandbox-inspect-e2e.test.ts`. |
| `sandbox_inspect` cannot change a workspace and reads only goals its personality may see and its own session. | `planInspect` (`extensions/tools-sandbox/src/argv.ts`), `createSandboxInspectPort` (`packages/wiring/src/sandbox-inspect.ts`); pinned by `argv.test.ts` and `sandbox-inspect.test.ts`. |
| The web Sandboxes page shows the same numbers and refuses the same actions as `ethos sandbox`. | Both call `packages/wiring/src/sandbox-admin.ts` (`sandboxListDoc`, `showWorkspace`, `hibernateWorkspace`, `destroyWorkspace`, `reapPlans`, `sandboxHealth`); pinned by `sandbox-admin-parity.test.ts`, `sandboxes.service.test.ts` and `sandbox-admin.test.ts`. |
| The web activity stream never shows a bound secret, only `‹secret:NAME›`. | The backend scrub above, then `scrubbedActivity` (`extensions/execution-sandbox/src/activity-feed.ts`, via `edgeActivity` in `packages/wiring/src/sandbox-admin.ts`) on every frame in `SandboxesService.activityStream`; pinned by `sandbox-sse.test.ts`. |
| An API key cannot call `sandboxes.*` or open `/sse/sandboxes/…`. | The `sandboxes` namespace has no `SCOPE_MAP` entry (`apps/web-api/src/middleware/dual-auth.ts`); pinned by `sandboxes-rpc.test.ts` ("a Bearer key is refused"). |
| Web destroy needs the typed confirmation, and a running goal's workspace also needs Force. | `confirm: z.literal(true)` (`packages/web-contracts/src/routes/sandboxes.ts`) and `destroyWorkspace`; pinned by `sandboxes-rpc.test.ts` and `sandbox-admin.test.ts`. |
| `idleMinutes`, `backstopExtraMinutes`, `retainHours` and `maxCostUsd` apply without a restart. | `createSandboxPolicySource` (`packages/wiring/src/sandbox-policy.ts`); pinned by `sandbox-policy.test.ts`. |

## Limits

- `execution.sandbox.workloads` (default `goals, evals, jobs, chat`) picks which work runs in the sandbox. Unlisted work runs on the personality's normal sandboxed backend (docker or ssh); if that would run on this machine or is refused, the command is refused (`SANDBOX_NORMAL_REFUSAL`, `packages/wiring/src/sandbox-workload-router.ts`).
- File tools (`read_file`, `write_file` and the rest) stay on this machine; only `terminal`, `run_code`, `run_tests` and `lint` run in the sandbox. The model is told so in its prompt (`sandboxNoteInjector`, `packages/wiring/src/sandbox-prompt-note.ts`).
- E2B seed snapshots never expire on E2B's side. Ethos deletes one when it forgets it (`SandboxLifecycleManager.forgetSeedSnapshot`, `deleteSnapshot`; `orphan-reaper.test.ts`). A snapshot orphaned by a crash between create and delete stays until you remove it in the E2B dashboard. `ethos doctor` shows the count.
- A goal's page shows compute spend beside LLM spend ("LLM $0.40 · compute $0.15", `GoalSpend`, `apps/web/src/features/goals/components/GoalSpend.tsx`; `apps/web/src/pages/__tests__/goal-compute-spend.test.ts`). Daytona storage while stopped is not in it.
- Children a goal delegates share its workspace. Create, hibernate, restore and destroy on one workspace are serialised (`KeyLanes.serial`, `extensions/execution-sandbox/src/key-lanes.ts`), but the children's commands run at the same time in the same box and can overwrite each other's files.
- Withholding plain secrets after untrusted output cannot reach back. A file that an earlier, untainted command wrote inside the box can still hold the secret, and a secret the agent saw before is scrubbed from later output but not unlearned. `postReadDowngrade.enabled: false` turns off the taint, so it also turns off the withholding.
- A command can write a secret it received into a file. A filesystem hibernate then keeps that file in the snapshot, until Wave 4's proxy on E2B and Vercel.
- Credential proxy: the provider sees the value (E2B returns it in its network info, which the adapter never logs or returns). Hosts are exact names only. A rotated value waits for the next restore: run `ethos sandbox hibernate <key>`, and the next command rebinds. E2B injects over HTTPS only. A tool that refuses to run without its env var (`gh` without `GH_TOKEN`) needs a placeholder, which Ethos does not set.
- Credential proxy, unverified until a live run: whether the default templates trust the provider's CA, whether a binding survives an Ethos restart while the box runs, whether a Vercel stop snapshot keeps the policy, and whether Vercel redacts header values on readback.
- A bind that fails after a restore leaves the provider's box running until its own idle backstop; the ledger keeps it hibernated and no command runs. The dev fake keeps its rules in memory only, so after an Ethos restart a running fake box sends no header until its next restore.
- A cloud sandbox's isolation is the provider's, not Ethos's. Ethos picks the box and its egress plan; it does not audit how the provider isolates boxes.
- `snapshotTtlHours` has no effect until git seeding ships.
- `sandbox_inspect` does not wait for the goal's own running command, so it can read a file mid-write. A hibernate or destroy does wait for the read.
- Hiding unbound secrets (a token a command typed itself) in the feed is pattern-based and can miss one.
- The web page has no button for a real reap; the serving process's orphan reaper runs the same sweep every 15 minutes, and `ethos sandbox reap` runs it now.
- On E2B, a command with no working directory runs in `/workspace`, which the adapter creates with `mkdir -p` right after each create (`createE2BSandboxProvider`, `extensions/execution-e2b/src/index.ts`; a box where that fails is killed). Whether every E2B template lets that `mkdir` succeed has not been checked against a live box.

## Troubleshoot

| Symptom | Fix |
|---|---|
| `sandbox provider 'fake' is not registered on this deployment` | Set `ETHOS_SANDBOX_FAKE=1` for the process and restart. |
| `no execution.sandbox.provider is set` | The personality declares `execution: remote` with `execution.remote: sandbox`. Set `execution.sandbox.provider`. |
| `cannot pin execution.sandbox.region` | The provider cannot pin regions. Remove `execution.sandbox.region`. |
| `execution.sandbox.env.<NAME> must be a ${secrets:…} reference` | Store the value with `ethos secrets set` and use the reference. |
| `credential-proxy-unsupported` | The provider cannot proxy credentials. Turn `execution.sandbox.proxy.<NAME>.enabled` off, or pick E2B or Vercel. |
| `process tools are not routed to a cloud sandbox in v1` | Expected. Run the work in the foreground with `terminal`. |
| A chat command is refused with "runs goal workspaces only" | Expected in Wave 0. Run it as a goal, or give the personality a docker posture. |
