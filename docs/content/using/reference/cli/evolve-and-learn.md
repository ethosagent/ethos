---
title: "CLI: batch, eval, evolve, learning and plugin commands"
description: "ethos batch, eval, evolve, learning, skills, keys and team commands."
kind: reference
audience: user
updated: 2026-12-05
---

## Synopsis {#synopsis}

Commands for batch runs, evaluation, evolution and skill, key and team management. Part of the [CLI reference](../cli.md).

## ethos batch {#ethos-batch}

Run a JSONL of prompts in parallel against the configured agent. Outputs JSONL. Required positional: `<tasks.jsonl>` — one task per line as `{"id": "...", "prompt": "..."}`. Optional: `--concurrency` (default `3`), `--output` (default `<input>.output.jsonl`), `--checkpoint` (default `<input>.checkpoint.json`) — re-running with the same checkpoint skips already-completed tasks.

Synopsis: `ethos batch <tasks.jsonl> [--concurrency <n>] [--output <out>] [--checkpoint <cp>]`

## ethos eval {#ethos-eval}

Score the agent's output against expected answers. Required: `--expected <file>` (JSONL keyed by `id`). Optional: `--scorer` (`exact` / `contains` / `regex` / `llm`, default `contains`), `--concurrency` (default `3`), `--output` (default `<input>.eval.jsonl`), `--evolve` to chain skill evolution after scoring, `--auto-approve` (with `--evolve`) to replay each evolved candidate inside the command so one that passes can promote under the [auto-promotion rules](../../explanation/learning-inbox.md#when-a-candidate-promotes-itself). Without `--auto-approve`, candidates wait in the learning inbox.

Synopsis: `ethos eval run <tasks.jsonl> --expected <expected.jsonl> [--scorer <name>] [--concurrency <n>] [--output <out>] [--evolve [--auto-approve]]`

## ethos eval suite, trend, compare and validate {#ethos-eval-suite}

Run graded task suites against a [personality](../../../getting-started/glossary.md#personality) and read the results. Needs Docker for `run` and `validate --docker`. Scores are stored in `~/.ethos/evals/evals.db`. Task and suite files: [Eval task format](../eval-task-format.md). Walkthrough: [Evaluate a personality](../../how-to/evaluate-a-personality.md). Source: `apps/ethos/src/commands/eval-suite.ts` and `eval.ts`.

Synopsis:

```
ethos eval suite list [--json]
ethos eval suite run <suite…|all> [--split train|heldout|all] [--sample N] [--attempts K] [--budget USD] [--concurrency N] [--model ID] [--tier fast|deep] [--keep-homes] [--json]
ethos eval trend <suite> [--last N] [--json]
ethos eval compare <runA> <runB> [--json]
ethos eval validate [<suite…|all>] [--write-lock] [--docker] [--json]
```

### Flags of `ethos eval suite run` {#ethos-eval-suite-run}

| Flag | Type | Default | Description |
|---|---|---|---|
| `<suite…>` or `all` | suite ids | required | `all` means `evalSuite.suites`. Mixing `all` with names is an error. |
| `--split` | `train`, `heldout` or `all` | `all` | Which tasks run. |
| `--sample N` | integer ≥ 1 | every task | Draw N tasks per personality with a fixed seed (`ethos-eval-cli-v1`), so a repeat draws the same tasks. |
| `--attempts K` | integer ≥ 1 | `1` | Attempts per task. pass@k needs at least 2. |
| `--budget USD` | number > 0 | `evalSuite.nightly.budgetUsd` (`3`) | Run cap. Past it no new attempt starts and the run ends `budget_stopped`. |
| `--concurrency N` | integer ≥ 1 | `min(4, evalSuite.maxConcurrency)` | Attempts in flight. Cut to `evalSuite.maxConcurrency`. |
| `--model ID` | string | configured model | Model override for this run. |
| `--tier fast\|deep` | enum | none | Force every task onto one tier. |
| `--keep-homes` | flag | off | Keep the eval homes of train attempts. Held-out homes are always deleted. |
| `--json` | flag | off | One JSON document on stdout. |

The run uses trigger `cli`. It is scored and recorded, then compared with each suite's last valid weekly run. It never writes an alert row or posts to a channel.

### Other commands {#ethos-eval-suite-others}

| Command | Description |
|---|---|
| `suite list` | Suites from `evals/suites` and `~/.ethos/evals/suites`, with train and held-out counts and whether the personality is installed. |
| `trend <suite> [--last N]` | The last N valid runs, newest first (default `10`): pass@1, 95% interval, flaky count, status, and a `*` where the fingerprint changed. Ends with the latest alert. |
| `compare <runA> <runB>` | Per shared suite: both pass rates over shared tasks, the delta with its 95% interval, and the changed fingerprint fields. |
| `validate` | Checks task files, lint rules and `evals/splits.lock.json`. `--write-lock` adds missing split entries. `--docker` runs each checker on the untouched fixture (must fail) and on the solution (must pass). |

### Exit codes {#ethos-eval-suite-exit-codes}

| Code | `suite run` | `validate` | `trend`, `compare`, `list` |
|---|---|---|---|
| `0` | Valid run, no would-be alert. | Everything passes. | Success. |
| `1` | The run would raise an alert (a soft or hard regression against the weekly baseline). | The bank has errors. | Not used. |
| `2` | Invalid run (over 5% infra errors, or under 80% of planned attempts), or a usage or config error. | A usage error, or `--docker` infra errors over 5% of graded tasks. | A usage error, or an unknown run id. |

`ethos status` and the weekly digest carry one eval line for scheduled runs (nightly and weekly) only.

## ethos evolve {#ethos-evolve}

Generate candidate skill files from session history or a prior eval run and submit them to the [learning inbox](../../explanation/learning-inbox.md) for the default personality. Nothing this command drafts goes live without a `pass` replay or a human. Supports both a newer subcommand style and the original flag-based style.

Synopsis (subcommand style):

```
ethos evolve status
ethos evolve run [--quiet]
ethos evolve apply <candidate-id | filename> | --all
ethos evolve prune [--older-than <days>] [--yes]
ethos evolve archive [--older-than <days>]
```

Synopsis (legacy flag style — backwards-compatible):

```
ethos evolve --eval-output <file> [--auto-approve]
ethos evolve --list-pending
ethos evolve --approve <candidate-id | filename> | --approve-all
ethos evolve --reject <candidate-id | filename>
```

### Subcommands {#ethos-evolve-subcommands}

| Subcommand | Description |
|---|---|
| `status` | Show the last evolver run from `~/.ethos/evolver-history.jsonl` and every skill candidate waiting in the learning inbox, with its id, destination filename, personality, origin and verdict. For Expression candidates too, use [`ethos learning list`](#ethos-learning). |
| `run [--quiet]` | Export recent sessions (last 7 days from `sessions.db`), run the evolver against them, and submit candidates to the learning inbox. `--quiet` suppresses progress output — the cron-safe equivalent of the legacy `--eval-output` path. |
| `apply <candidate-id \| filename> \| --all` | Approve a waiting skill candidate through the learning inbox, named by id or by its destination filename. Approves only a candidate whose replay verdict is `pass`; any other needs `ethos learning approve <id> --override "<reason>"`. `--all` tries every waiting skill candidate. A filename that matches more than one candidate is refused. |
| `prune [--older-than <days>] [--yes]` | Reject waiting skill candidates submitted more than `<days>` ago (default `7`) through the learning inbox. Nothing is deleted: each stays on record as `rejected` and writes a `learning.reject` row. Asks for confirmation unless `--yes`. |
| `archive [--older-than <days>]` | Move live skill files (`~/.ethos/skills/*.md`) whose modification time is older than `<days>` (default `30`) into `~/.ethos/skills/.archive/<YYYY-MM-DD>/`, with a `manifest.json`. Measured by file mtime, not by use. |

### Legacy flags {#ethos-evolve-legacy-flags}

| Flag | Description |
|---|---|
| `--eval-output <file>` | Run evolution against a specific eval output file and submit candidates to the learning inbox. |
| `--auto-approve` | With `--eval-output`, replay each new candidate inside the command. A candidate promotes only on a `pass` verdict, to a personality-scoped destination, when the personality sets no explicit `review`. The flag stands in for the global `autoApprove` knob for this run. |
| `--list-pending` | List waiting skill candidates from every origin. |
| `--approve <candidate-id \| filename>` | Same as `apply`: approves a `pass` candidate only. `--accept` is an alias. |
| `--approve-all` | Same as `apply --all`. `--accept-all` is an alias. |
| `--reject <candidate-id \| filename>` | Reject a waiting skill candidate. It stays on disk with status `rejected`. |

## ethos learning {#ethos-learning}

Review, replay, approve, reject and roll back learning candidates: every skill and Expression change a learning path drafted. Decisions go through `LearningInbox` ([`extensions/learning-inbox/src/inbox.ts`](https://github.com/ethosagent/ethos/blob/main/extensions/learning-inbox/src/inbox.ts)), the same class the web dashboard's Learning page and Living Soul section decide through. For what a replay measures and when a candidate promotes itself, see [Why does a learned change need a replay before it goes live?](../../explanation/learning-inbox.md).

Synopsis:

```
ethos learning list [--personality <id>] [--all]
ethos learning show <id>
ethos learning replay <id>
ethos learning approve <id> [--override "<reason>"]
ethos learning reject <id> [--reason "<text>"]
ethos learning rollback <id> [--reason "<text>"]
```

### Subcommands {#ethos-learning-subcommands}

| Subcommand | Description |
|---|---|
| `list` | Candidates waiting for a decision (`pending_replay`, `pending_review`), newest first. `--personality <id>` filters to one personality. `--all` lists every status. |
| `show <id>` | Evidence, proposed content, the newest replay scorecard with its limitations, rollback availability for a promoted candidate, and the candidate's timeline from `audit.jsonl`. |
| `replay <id>` | Replay a waiting candidate now: a dry run of every selected case on real models, which costs money. May auto-promote under the resolver. Refused when `learningReplay.enabled` is `false`. |
| `approve <id>` | Promote a waiting candidate. A verdict other than `pass`, including never replayed, is refused unless `--override "<reason>"` is given; the reason is recorded in `audit.jsonl`. Writes a `learning.approve` or `learning.override` row to `ethos audit decisions`. |
| `reject <id>` | Mark a waiting, `invalid` or `stale` candidate `rejected`. `--reason` is optional. Writes `learning.reject`. |
| `rollback <id>` | Undo a promotion. A skill gets its prior bytes back, or a created file is removed; refused when the live file was edited since promotion. An Expression reverts only when it is the personality's latest promoted Expression candidate. Writes `learning.rollback`. |

### Examples {#ethos-learning-examples}

```
ethos learning list --personality researcher
ethos learning approve c-mf3k2x-a1b2c3 --override "replay incomplete: new personality, no case pool yet"
ethos learning rollback c-mf3k2x-a1b2c3 --reason "tone drifted in real chats"
```

### Exit codes {#ethos-learning-exit-codes}

| Code | Meaning |
|---|---|
| `0` | Success, including a replay that ended in a verdict other than `pass`. |
| `1` | Missing id, unknown subcommand, unknown candidate, or a refusal (`override_required`, `stale`, `invalid`, `live_edited`, `not_latest`, `replay_unavailable`). |

## ethos world {#ethos-world}

Create, inspect, export and govern the world model: a typed, time-aware graph of the people, teams and things your agents reason about. This is the owner's command line; it reads and writes through the same services as the web app's Worlds page, so every write is recorded as `cli:<your user>`. Needs `world.enabled: true` in `config.yaml`, otherwise it exits `1` with `NOT_CONFIGURED`.

Synopsis:

```
ethos world list [--json]
ethos world create <slug> [--template company|watchlist] [--audience owner_only|shareable] [--title "<text>"]
ethos world show <slug> [--tree] [--as-of <date>] [--entity <name>] [--json]
ethos world export <slug> --yaml|--csv|--json|--graphml|--mermaid|--jsonl [--as-of <date>]
ethos world import <slug> <file>
ethos world proposals <slug> [--json]
ethos world accept <proposalId>
ethos world reject <proposalId> [--reason "<text>"]
ethos world grant <slug> <personality> --read|--propose
ethos world revoke <slug> <personality>
ethos world mount <personality> <slug> --mode read|propose [--as <alias>]
ethos world unmount <personality> <slug>
ethos world purge <slug> [--entity <name>] --reason "<text>" [--yes]
```

`<slug>` names a shared world. `personality:<id>` names a personality's private world for `show`, `export`, `import`, `proposals` and `purge`.

### Subcommands {#ethos-world-subcommands}

| Subcommand | Description |
|---|---|
| `list` | Every shared world with its audience, backend, live entity count and pending proposals. |
| `create <slug>` | Write `world.yaml`. `--template company` seeds the schema with Company, Team and Person (audience `owner_only`); `--template watchlist` seeds stocks, sectors and events (audience `shareable`). `--audience` overrides the template's default. |
| `show <slug>` | Summary: audience, grants, schema version, counts. `--tree` prints the org chart (company, teams, people) that the terminal chat's `/world <slug>` also shows. `--entity <name>` shows one entity, or with `--tree` only its subtree. `--as-of <date>` reads the graph as it was on that date. |
| `export <slug>` | Writes one format to stdout and nothing else: `--yaml` (facts), `--csv` (entities then links), `--json`, `--graphml`, `--mermaid`, `--jsonl` (MCP memory format). |
| `import <slug> <file>` | Reads `.yaml`, `.json`, `.jsonl` or `.csv`. Every fact goes through the schema; a bad file imports nothing. |
| `proposals <slug>` | Facts and schema changes agents proposed, waiting for you. |
| `accept <id>` / `reject <id>` | Replay a proposal as written, or close it so it is not proposed again. |
| `grant` / `revoke` | Add a personality to the world's readers (`--read`) or proposers (`--propose`, which includes reading), or remove every grant. |
| `mount` / `unmount` | Write `personalities/<id>/worlds.yaml`. A mount does nothing until the world grants the personality. |
| `purge <slug>` | The only delete: removes every row of the world, or of one `--entity`. Asks you to confirm; without a terminal it refuses unless `--yes` is given. `--reason` is required and recorded. |

### Exit codes {#ethos-world-exit-codes}

| Code | Meaning |
|---|---|
| `0` | Success. |
| `1` | `WORLD_NOT_FOUND` (unknown world, entity, personality or proposal), `WORLD_SCHEMA_INVALID` (a file or template did not validate), `WORLD_CONFLICT` (the slug exists, or a fact clashes), `INVALID_INPUT` (a missing flag, or `purge` without a terminal and without `--yes`), or `NOT_CONFIGURED`. |

## ethos plugin {#ethos-plugin}

Install, list, and remove individual plugins (npm packages or local paths), and manage the capability grant each install records. For a personality-attachment overview, use [`ethos plugins`](setup-and-chat.md#ethos-plugins).

Synopsis: `ethos plugin [list | install <path-or-pkg> [--personality <id>] [--yes] | remove <id> | grants [--json] | revoke <id> | credentials <id>]`

A plugin runs inside the `ethos` process with your files, your environment, and your API keys. Installing one is equivalent to running arbitrary code as your user. The pre-install safety scan is a static read of the source: advisory, not a sandbox. `install` shows what the plugin declares, takes your consent, and writes a capability grant before any code lands.

| Subcommand or flag | What it does |
|---|---|
| `install <pkg>` | Downloads to a temp dir, scans, shows the declared capabilities, prompts, then installs. Red scan findings block the install outright. |
| `install <pkg> --yes` | Records the grant unattended. Without a TTY (or under `ETHOS_MANAGED=1`) and without `--yes`, the install is refused rather than auto-granted. |
| `grants [--json]` | Lists each recorded grant: source, declared capabilities, consent mode, and the scan findings as they stood at install. |
| `revoke <id>` | Withdraws a grant. The loader refuses to import that plugin from the next load, and will not auto-install it from a personality lockfile. It cannot undo what an already-loaded plugin did. |

## ethos skills {#ethos-skills}

Install ClawHub-compatible skills (markdown files with frontmatter). `list` (default) shows installed skills. `install <slug>` installs from ClawHub — slug formats: `owner/repo`, `github:owner/repo`, `github:owner/repo/path`. `update [<slug>]` updates one or all. `remove <slug>` uninstalls. `history`, `diff`, `restore`, `lock` and `unlock` work on flat skill files and are on [their own page](skills-history.md).

Synopsis: `ethos skills [list | install <slug> | update [<slug>] | remove <slug> | history | diff | restore | lock | unlock]`

## ethos keys {#ethos-keys}

Manage the API-key rotation pool at `~/.ethos/keys.json` (chmod 600). `list` (default) prints masked keys with labels and priorities. `add <key> [--label <name>] [--priority <n>]` appends; priority defaults to `50` and higher values are chosen first. `remove <index>` deletes the 1-based entry.

Synopsis: `ethos keys [list | add <api-key> [--label <name>] [--priority <n>] | remove <index>]`

## ethos set {#ethos-set}

Set or inspect the active context that `chat` and `serve` route through. `ethos set` with no args prints the current context. `ethos set personality <id>` routes to a single personality; `ethos set team <name>` routes to a team coordinator (start it separately with `ethos team start <name>`).

Synopsis: `ethos set [personality <id> | team <name>]`

## ethos team {#ethos-team}

Manage team manifests and the supervisor lifecycle.

Synopsis: `ethos team [list | create <name> | <name> add <personality> | <name> remove <personality> | start <name> | stop <name> | status <name> | logs <name> [--member <id>]]`

## ethos mesh {#ethos-mesh}

Inspect mesh-level runtime state (live member counts, per-mesh registries).

Synopsis: `ethos mesh [list | status <name> | create <name> | destroy <name>]`

## See also {#see-also}

- [CLI reference](../cli.md): the index of every section and its page.
