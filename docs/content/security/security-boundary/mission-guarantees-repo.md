---
title: "What do the mission repo, git host, CI and shell rows guarantee, and where does each stop?"
description: "The five G-MSN rows for a mission's coding agent, repo, host git, CI note and contained shell: the enforcing file and symbol, what each does not cover, and the tests that pin it."
kind: explanation
audience: shared
updated: 2026-12-07
---

## Context

These five rows continue the mission rows on [What does the mission safety envelope guarantee?](mission-guarantees.md). They are part of the register on [What does Ethos guarantee?](../security-boundary.md#register), follow the rows of that page in document order, and use the same fields: claim, enforcing code, what is not covered, the tests that pin it, and what to add yourself. Mission limits that are not rows are listed in the mission section of [Gaps, disclosed](beyond-the-register.md#gaps).

## Discussion

### G-MSN-ACP — A coding agent working for a mission passes the same gate {#g-msn-acp}

- **Claim.** A coding agent working for a mission passes the same grant decision on every permission request it raises over ACP, after the personality's deny rules.
- **Enforced at.** [`acp-gate.ts:76`](https://github.com/ethosagent/ethos/blob/main/extensions/mission-runner/src/act/acp-gate.ts#L76) (`createMissionAcpGate`, over `decideMissionCall`).
- **Explicitly not covered.** What the coding agent does with files in the box that it was already allowed to read.
- **Verify it yourself.** `extensions/mission-runner/src/__tests__/mission-acp-gate.test.ts` and `extensions/execution-coding-agents/src/__tests__/runner-mission.test.ts`.
- **If you need more.** Register only the coding agents you trust for a mission's repo.

### G-MSN-GITREPO — The box has no path to the mission repo {#g-msn-gitrepo}

- **Claim.** A mission's sandbox box never names, mounts or reaches the mission's git remote. Every `git` call that touches the granted remote or its staging repo runs on the host; the box runs only the worktree's own git, in `/workspace/repo`. A branch leaves the box as a base64 git bundle over the sandbox exec's stdout, is capped at 64 MB (`bundle_too_large`; the host stops reading and aborts the exec once the base64 passes that size, so a box that streams without end cannot grow host memory), is fetched on the host with `transfer.fsckObjects`, and is pushed only if its tip equals the sha the action ledger recorded (`bundle_mismatch`). The push is create-only (`--force-with-lease=refs/heads/<branch>:`, an empty expected value). The repo's history reaches a native mission goal's box (`goal:<id>`) the same way: a host bundle of the remote's `main` fed on stdin, or `git init` when the remote is empty; a seed that fails is `mission_seed_failed` and the turn does not run.
- **Enforced at.** `createMissionGitExec` in `mission-host-git.ts` (`where: 'remote'` goes to the host, never the box; the file is the enforcement point of G-MSN-GITHOST, so it is named here and not linked), [`git.ts:228`](https://github.com/ethosagent/ethos/blob/main/extensions/tools-missions/src/git.ts#L228) (`git_push` moves the branch through `bundleOf`), [`mission-git-transfer.ts:51`](https://github.com/ethosagent/ethos/blob/main/packages/wiring/src/mission-git-transfer.ts#L51) (`createBundleTransfer`; `seedGoalWorkspace` is in the same file; the read cap is `maxStdoutBytes` of `inBox` in `mission-docker-host.ts`). Pinned by `mission-host-git.test.ts` ("sends where:remote to the host and never to the box"), `git-push.test.ts` ("no in-box (worktree) argv names the remote path", "pushes create-only", "bundle_mismatch / bundle_too_large"), `mission-git-host-e2e.test.ts` (a real bare repo behind a fake box: "the box is never given the remote path", "bundle_mismatch"), `mission-box-cap.test.ts` (a box that streams without end is `bundle_too_large` and the host stops reading) and `mission-seed.test.ts`.
- **Explicitly not covered.** What the box does with the repo's content it was seeded with: the clone of `main` is readable by the agent, and the agent's own commits can hold anything. Content on the staging repo is never garbage-collected. A box that cannot take stdin cannot be seeded (the goal does not run). `git_merge` and the merge undo move a ref with `update-ref` on the host; the undo's rewind fires no post-receive hook (git fires `reference-transaction`, git 2.28 and later). **Object checking depends on the host's git.** `-c transfer.fsckObjects=true` is passed on the bundle fetch, but whether that git version applies it to a fetch from a bundle file is not verified for versions before about 2.46, and there is no version check, so on an older host git a malformed object in a bundle may reach the staging repo unchecked.
- **Verify it yourself.** `pnpm vitest run packages/wiring/src/__tests__/mission-git-host-e2e.test.ts packages/wiring/src/__tests__/mission-seed.test.ts packages/wiring/src/__tests__/mission-box-cap.test.ts extensions/tools-missions/src/__tests__/git-push.test.ts`.
- **If you need more.** Give the repo's own CI no credentials the agent could use, keep the granted remote a local bare repo you can inspect, and run a host git of 2.46 or later.

### G-MSN-GITHOST — The host runs only an allow-listed git, against the granted remote and the staging repo {#g-msn-githost}

- **Claim.** The host git a mission uses is spawned from a binary resolved at compose time on a fixed `PATH`, with no shell, argv unchanged, and an environment of exactly `PATH`, `HOME`, `GIT_CONFIG_NOSYSTEM=1`, `GIT_CONFIG_GLOBAL=/dev/null` and `GIT_TERMINAL_PROMPT=0`. Every call starts `--git-dir <dir>` where `<dir>` is the mission's granted remote (`charter.grant.git.remote`) or its staging repo, and an empty mission id, a mission with no grant or any other directory is refused without a spawn. The only subcommands are `rev-parse --verify`, `symbolic-ref --short HEAD`, `merge-base --is-ancestor`, `for-each-ref`, `notes --ref=ci show`, `update-ref` (a branch ref with a compare value, `--create-reflog -m <note>`, `-d`), `bundle create` (into the mission's state directory) on the remote; and `init --bare`, a `-c transfer.fsckObjects=true fetch` of a bundle in the state directory, `rev-parse --verify refs/incoming/<branch>` and the create-only `push` to the granted remote on the staging repo. `config`, `gc`, `hook`, `notes add`, any other `-c` and `core.hooksPath` are refused.
- **Enforced at.** [`mission-host-git.ts:166`](https://github.com/ethosagent/ethos/blob/main/packages/wiring/src/mission-host-git.ts#L166) (`createHostGitExec`), with the grammars in [`remoteAllowed`](https://github.com/ethosagent/ethos/blob/main/packages/wiring/src/mission-host-git.ts#L71) and [`stagingAllowed`](https://github.com/ethosagent/ethos/blob/main/packages/wiring/src/mission-host-git.ts#L126). Pinned by `mission-host-git.test.ts` ("spawns the resolved git ... five keys", "allows exactly the mission-git subcommands", "refuses everything else without spawning").
- **Explicitly not covered.** The remote repo's own hooks: a `post-receive` hook runs on the host with this environment when a push lands. The allow-list does not inspect what it does, and the git binary's own bugs are the host's. The remote's own `config` is honoured (`--git-dir` reads it), so a remote that someone else can write is not safe to grant.
- **Verify it yourself.** `pnpm vitest run packages/wiring/src/__tests__/mission-host-git.test.ts`.
- **If you need more.** Grant a bare repo only the owner can write, and put the CI the hook runs in a container.

### G-MSN-CI — A merge needs a green CI note that the box cannot write {#g-msn-ci}

- **Claim.** `git_merge` fast-forwards the default branch only when the commit has a `refs/notes/ci` note that reads exactly `green` (`red`, `pending`, anything else and no note refuse it `ci_not_green`). The note is read on the host for the mission's own id, from a repo the box cannot reach (G-MSN-GITREPO), so an agent cannot write its own CI result. An empty mission id answers no CI.
- **Enforced at.** [`git-merge-probe.ts:66`](https://github.com/ethosagent/ethos/blob/main/extensions/tools-missions/src/git-merge-probe.ts#L66) (`createGitNotesCi`) over `createMissionGitExec` (see G-MSN-GITREPO and G-MSN-GITHOST). Pinned by `git-merge-probe.test.ts` ("reads the note on the host for the REAL mission id") and `mission-git-host-e2e.test.ts` ("git_merge lands only after CI is green").
- **Explicitly not covered.** **The hook runs agent-influenced code on the host.** The repo's `post-receive` hook builds and tests the commits the agent pushed, with host privileges and no sandbox; whoever installs the hook must containerize it, or the agent's commits can write any note. The merge is a plain `update-ref`, so no post-receive hook (and no CI) runs for the merge itself.
- **Verify it yourself.** `pnpm vitest run extensions/tools-missions/src/__tests__/git-merge-probe.test.ts packages/wiring/src/__tests__/mission-git-host-e2e.test.ts`.
- **If you need more.** Run the CI hook in a container with no network and no credentials, and have it write the note from outside the repo's push path.

### G-MSN-EXEC — A mission goal's shell runs only where it is shown to be in the box {#g-msn-exec}

- **Claim.** A native mission goal turn runs `shared`, which removes the shell tools. They come back (`terminal`, `run_code`, `run_tests`, `lint`, and nothing else) only when all of these hold: the goal's origin is `mission:<id>` and its engine is the native loop; the turn personality's execution posture is a sandbox and `goals` is a sandbox workload (`containedInSandbox`); the turn is a `goal:<id>:attempt-<n>` session with `skipMemoryPrefetch` and no incognito lineage. The grant gate then asks the same question again at each call and refuses `exec_not_contained` if the answer is no; for a delegated child session (`:sub:`, `:moa:`, `:mesh:`, `:job:`) it asks with the root key the tool derives its box from (`childContainedCtx`), so the gate and the tool agree on which box a call reaches. The `process_*` tools never come back: they read and stop processes on the HOST registry and are refused `host_process`. Memory, session history and the host file tools stay refused (G-MSN-GRANT).
- **Enforced at.** `admitsMissionContainedExec` with `withSharedAudienceExclusions` in `packages/core/src/agent-loop/audience.ts`, called once from `setupTurn` (`stages/turn-setup.ts`); both files are the enforcement points of G-MEM, so they are named here and not linked. The only setter of the flag is [`mission-act-binding.ts:212`](https://github.com/ethosagent/ethos/blob/main/packages/wiring/src/mission-act-binding.ts#L212) (`MissionActBinding.attempt`). The per-call backstop is [`grant-gate.ts:373`](https://github.com/ethosagent/ethos/blob/main/extensions/mission-runner/src/act/grant-gate.ts#L373) (`exec_not_contained`), because a tool with no routed backend falls back to `bash -c` on the host. Decision record: [ADR 0015](https://github.com/ethosagent/ethos/blob/main/docs/decisions/0015-mission-contained-exec-readmit.md).
- **Explicitly not covered.** What the shell does inside the box: box egress and any secret the box proxies are not checked, so a box with open egress can send out what the agent read. The shell classifier is a regex tripwire, not a boundary; the box is the boundary. A plain (non-mission) binding on an untainted run is not governed by this row.
- **Verify it yourself.** `pnpm vitest run packages/core/src/__tests__/mission-exec-readmit.test.ts packages/wiring/src/__tests__/mission-exec-census.test.ts packages/wiring/src/__tests__/mission-act-ethos-coder.test.ts extensions/mission-runner/src/__tests__/mission-grant-gate.test.ts`.
- **If you need more.** Run missions on a sandbox provider with no network and no credentials, or set `coding_agent: claude`, which runs in its own box.

## Trade-offs

Splitting the mission rows over two pages keeps each inside the docs size limit, at the cost of one more click to reach these five. The rows count toward the same closed list, and `scripts/check-architecture.mjs` reads every file in `REGISTER_DOCS`, so a row here needs an anchor in `.architecture-state.yaml` exactly as a row on the register page does.

## See also

- [What does the mission safety envelope guarantee?](mission-guarantees.md)
- [What does Ethos guarantee?](../security-boundary.md#register)
- [Gaps, disclosed](beyond-the-register.md#gaps)
