# @ethosagent/tools-missions

Tools a mission uses to act outside its sandbox or to talk to its owner. The ones that act record
their effect in the mission action ledger before it runs, and are judged by the grant gate before
the call starts. Every tool takes injected ports; the package does not import `mission-runner`.

## Tools

| Name | Signature |
|---|---|
| `git_push` | `({ remote, branch }) → "pushed <branch> at <sha> to <remote>"` |
| `pr_open` | `({ repo, head, base, title, body }) → "opened PR #<n> on <repo>: <url>"` |
| `mission_define` | `({ charter_yaml }) → "Draft saved: <name>..."` |
| `mission_status` | `({ mission_id? }) → one status sentence` |
| `mission_report` | `({ mission_id }) → "Report queued..."` |
| `mission_schedule` | `({ at, reason }) → "Scheduled a wake for <iso>."` or `not_available` with `max_pending`, `past_ends_on`, `budget_refused`, `scheduling_not_enabled`, `busy` |

### `git_push`

Pushes a local branch to the one local bare repo named by the charter's `grant.git.remote`.

- `remote` must be an absolute path. A URL, a relative path or a `~` path is refused. The grant gate
  matches the normalized path exactly (`GIT_PUSH_META` in
  `extensions/mission-runner/src/act/tool-meta.ts`).
- `main`, `master` and `HEAD` are refused. A branch that is already on the remote at another commit
  is refused. The push never uses `--force`; `git` runs through an injected `GitExec` (argv, no shell).
- Undo deletes the pushed branch with `git update-ref -d <ref> <sha>` (`createGitPushUndoPort`).

### `pr_open`

Opens a pull request on the granted GitHub repo. Level 1, reversible.

- `repo` is `org/name` (`[A-Za-z0-9._-]+` each, no `.` or `..`); `head` and `base` are plain branch names.
- The token comes from `GitHubTokenPort.tokenFor(missionId, repo)` on every call (short-lived, scoped
  to that repo). `null` or a throw answers `no_github_credential` before anything is recorded. The token
  goes only into the `Authorization` header; GitHub error bodies are never echoed, only the status.
- The request goes through `safeFetch` with the allow list `api.github.com`.
- The undo recipe is `{ repo, head, base }` (the PR number does not exist yet when the intent is
  recorded). `createPrOpenUndoPort` closes the PR (`PATCH state=closed`), taking the number from the
  settled result or finding the open PR by head branch.
- A tainted run may open a PR: it is reversible. `refuseIfTainted()` (`taint.ts`) is the guard every
  irreversible tool calls first; it answers `tainted_context`.

### `mission_define`

Drafts a charter from chat through `MissionCharterPort.save` with `{ yaml, actor }` only. It never
sets a confirm flag and cannot activate. A refusal that needs the owner (`widening_requires_owner`,
`owner_required`, ...) answers "needs owner confirmation" and nothing is claimed saved.

### `mission_status` and `mission_report`

`mission_status` returns the sentence from `MissionStatusPort.statusOf` (wiring binds it to
`renderMissionStatus`). `mission_report` queues through `MissionReportPort.queue`; it sends nothing.

## Wiring (Task 2.5c)

The package is not registered in any personality toolset yet. Wiring must:

- bind the ports: `ledger` (`MissionActionLedger.run`), `exec` (sandbox git), `resolveMission`,
  `tokens: GitHubTokenPort` (production binding is open, plan H1; unbound tools answer
  `no_github_credential`), `charters` (`MissionCharterService`), `resolveActor` (MUST be a non-owner
  chat actor), `status`, `reports`;
- merge `GIT_PUSH_META` and `PR_OPEN_META` into the mission tool table;
- pass `createGitPushUndoPort(exec)` and `createPrOpenUndoPort({ tokens })` as
  `undoPorts.git_push` and `undoPorts.pr_open`.

## Capabilities

Every tool declares empty capabilities (`{}`); they reach the outside only through their injected ports
(and `pr_open` through `safeFetch`).
