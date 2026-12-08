# ADR 0016 — A mission can mount one owner workspace folder

## Status

Accepted, 2026-12-08, by the owner. It adds no law and edits no frozen schema. The register row [G-MSN-WSFOLDER](../content/security/security-boundary/mission-guarantees-repo.md#g-msn-wsfolder) publishes the guarantee.

## Context

A docker mission box runs in a container with no host mounts, so the owner sees the agent's code only by cloning `grant.git.remote`. Owners asked to watch the files change in their own editor.

Two designs were weighed. A mirror (copy out on each commit) keeps the host folder inert but is always behind and needs a second writer to keep honest. A real mount shows every write at once, at the cost that the agent can write anything into a folder on the owner's machine. The owner chose the real mount.

## Decision

1. **One optional charter field.** `workspace.folder` (docker provider only). The charter schema and `MissionCharterSchema` in `packages/types` are not on the frozen roster. The sandbox provider contract is, so the mount path is a dependency of `createDockerBoxProvider` (`workspaceMount`), not a new `SandboxSpec` field.
2. **One bind mount, nothing else.** `/workspace/repo`, read-write, source passed as the resolved real path. `assertMountSource` (`extensions/execution-docker-box/src/args.ts`) refuses a malformed source again at the docker boundary.
3. **The git dir stays out.** `GIT_DIR=/workspace/.mission-git`, `GIT_WORK_TREE=/workspace/repo` are set on the container, so the host folder never holds a `.git` written by the box. The seed is `git init`, `fetch` of the bundle and `reset --hard FETCH_HEAD`, not a clone.
4. **Vet twice, on the host.** `vetWorkspaceFolder` (`packages/wiring/src/mission-workspace-folder.ts`) runs at the preflight and again at box creation: absolute, not `/` or the home folder or an ancestor, no overlap with the state dir, the git remote or the verify dir, no symlink in any component, owned by the user, empty or already marked on first use, no top-level `.git`. A `.ethos-mission` marker holds the mission id, so one folder serves one mission.
5. **Raw `node:fs` carve-out.** The vet needs `lstat`, `realpath`, `chmod` and `mkdir` on an owner path outside `~/.ethos/`. `packages/wiring/` is already on the `no-raw-fs.test.ts` allowlist; `.claude/rules/fs-carveouts-host.md` records the reason.
6. **A standing warning.** The preflight always adds `workspace_folder_live`, naming the IDE, git, direnv and npm auto-run risk. The status page shows `Code: <folder> (live)`.

## Consequences

- The agent can write a `.envrc`, a `.vscode/tasks.json` or a package script into a folder you open on your own machine. The warning is the only control; a real mount cannot prevent it.
- A swap of the folder between the vet and the docker bind by the same user is not excluded.
- The marker is a file the agent can edit; it stops two missions sharing a folder by mistake, not by intent.
- Goals of one mission share the folder; a later goal's box re-seeds tracked files from `main`.
- On Linux a 0700 folder owned by your user may not be writable by container root with all capabilities dropped. It was live-tested on Docker Desktop for macOS only.
- On macOS give the real path: a path through the `/var` symlink is refused by design.
