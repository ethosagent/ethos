# @ethosagent/tools-missions

Tools a mission goal uses to act outside its sandbox. Each one records its effect in the mission
action ledger before it runs, and is judged by the grant gate before the call starts.

Today the package holds one tool. `pr_open`, `pr_merge` and the rest arrive with later tasks.

## Tools

| Name | Signature |
|---|---|
| `git_push` | `({ remote, branch }) → "pushed <branch> at <sha> to <remote>"` |

### `git_push`

Pushes a local branch to the one local bare repo named by the charter's `grant.git.remote`.

- `remote` must be an absolute path. A URL (`https://github.com/...`), a relative path or a `~` path
  is refused. The grant gate matches the normalized path exactly (`GIT_PUSH_META` in
  `extensions/mission-runner/src/act/tool-meta.ts`).
- `main`, `master` and `HEAD` are refused. A branch that is already on the remote at another commit
  is refused.
- The push never uses `--force`. `git` runs through an injected `GitExec` (an argv array, no shell).
- Undo deletes the pushed branch with `git update-ref -d <ref> <sha>`, so it only deletes while the
  branch still points at the pushed commit (`createGitPushUndoPort`).

## Wiring

The package is not registered in any personality toolset yet. Task 2.5 binds `ledger`, `exec` and
`resolveMission`, merges `GIT_PUSH_META` into the mission tool table, and passes the undo port to
the ledger as `undoPorts.git_push`.

## Capabilities

`git_push` declares empty capabilities (`{}`); it reaches `git` only through the injected `GitExec`.
