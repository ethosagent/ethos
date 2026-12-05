---
title: "Eval task format"
description: "Directory layout, task.yaml fields, checker kinds, suite.yaml and the splits lock file for ethos eval suites."
kind: reference
audience: user
slug: eval-task-format
updated: 2026-12-05
---

## Synopsis {#synopsis}

One eval task is one directory with a `task.yaml` manifest and three sibling folders. A suite is a directory of tasks plus a `suite.yaml`. Both manifests are parsed by zod schemas that reject unknown keys. Walkthrough: [Evaluate a personality](../how-to/evaluate-a-personality.md).

## Source {#source}

- Schemas: [`extensions/eval-harness/src/suite/schema.ts`](https://github.com/ethosagent/ethos/blob/main/extensions/eval-harness/src/suite/schema.ts) (`EvalTaskSchema`, `SuiteManifestSchema`).
- Lint rules: [`suite/validate.ts`](https://github.com/ethosagent/ethos/blob/main/extensions/eval-harness/src/suite/validate.ts) (`validateSuite`).
- Drift gate: `extensions/eval-harness/src/__tests__/task-format-doc-sync.test.ts` fails when a field of `EvalTaskSchema` has no row in the table below, or its Required cell disagrees with the schema.

## Directory layout {#layout}

```
<suite-root>/<suite-id>/
  suite.yaml
  tasks/<task-slug>/
    task.yaml
    fixture/      copied into the attempt workspace before the agent starts
    checker/      hidden: mounted read-only at /checker after the agent finishes
    solution/     reference solution the validity gate runs the checker on
```

| Root | Holds | Read by |
|---|---|---|
| `evals/suites/<suite-id>/` in the repo | Built-in suites. | `ethos eval validate`, `ethos eval suite run`. |
| `~/.ethos/evals/suites/<suite-id>/` | Your suites. | `ethos eval suite run`. |

`fixture/` is the agent's starting workspace. `checker/` is not in the workspace while the agent runs, and the checker runs in a fresh container with the workspace mounted read-only (`runInCheckerSandbox`, `extensions/eval-harness/src/checkers/sandbox-run.ts`). For a task with a `command` checker, a `fixture/checker/` directory is a lint error: the agent could read it.

## task.yaml fields {#task-fields}

Every object is strict: an unknown key is a load error.

| Field | Type | Required | Default | Meaning |
|---|---|---|---|---|
| `schemaVersion` | literal `1` | yes | none | Manifest version. |
| `id` | string | yes | none | `<personality>/<category>/<slug>`, three non-empty segments. Globally unique and immutable: it decides the split. |
| `personality` | string | yes | none | Must equal the first segment of `id`. The personality must be installed at run time. |
| `category` | string | yes | none | Must equal the second segment of `id`. Trend and alerts group by it. |
| `difficulty` | `easy`, `medium` or `hard` | yes | none | A label. Nothing weights by it. |
| `input` | object | yes | none | What the agent is given. |
| `input.prompt` | string | yes | none | The first user message. |
| `input.turns` | list of strings | no | none | Scripted follow-up user messages, at most 3. |
| `env` | object | yes | none | The agent's container. |
| `env.image` | string | yes | none | Digest-pinned image: `name@sha256:<64 hex>`. A tag alone is refused. Each task states its own image; the suite's `defaults.image` is not inherited. |
| `env.network` | `none` or `bridge` | yes | none | `bridge` is refused unless the suite sets `network: bridge`. |
| `env.memoryMb` | number | yes | none | Declared memory. The container gets 3 times this, capped at 8192 MB. |
| `env.cpu` | number | yes | none | Declared CPUs. The container gets 3 times this, capped at 4. |
| `env.timeoutSec` | number | yes | none | Wall-clock limit for the attempt. |
| `env.seedMemory` | list of strings | no | none | Files from `fixture/` copied into the eval home as the starting memory. Without it, memory starts empty. |
| `checker` | object | yes | none | How the attempt is graded. See [Checker kinds](#checker-kinds). |
| `checker.kind` | enum | no | none | One of `command`, `files`, `state`, `answer`, `tool`, `rubric`, `external`. Required unless `all` is non-empty. |
| `checker.run` | string | no | none | The kind's payload. Its shape depends on `kind`. |
| `checker.timeoutSec` | number | no | `120` | Limit for `command`, `files` and `state` checkers. |
| `checker.all` | list of checkers | no | none | Each item has the same fields as `checker`. The task passes only when every item passes, and scores their mean. |
| `budget` | object | yes | none | Per-attempt caps. |
| `budget.maxCostUsd` | number | yes | none | Past this cost the attempt aborts with outcome `budget_exceeded`. |
| `budget.maxToolCalls` | number | yes | none | Past this many tool calls the attempt aborts. |
| `source` | object | yes | none | Where the task came from. |
| `source.kind` | `authored`, `templated`, `mined` or `public` | yes | none | `authored` requires a `solution/` directory. `public` tasks never reach learning. |
| `source.author` | string | no | none | Free text. |
| `rubricReason` | string | no | none | Required when every checker is `rubric`: why no executable checker fits. |

Example (`evals/suites/engineer/tasks/capitalize-words/task.yaml`):

```yaml
# ethos-eval-canary: 8c1f4e2a9b07d6c3
schemaVersion: 1
id: engineer/feature/capitalize-words
personality: engineer
category: feature
difficulty: medium
input:
  prompt: |
    Implement capitalizeWords in lib/cap.js (not present yet). Existing smoke test must still pass after you add the module.
env:
  image: ethosagent/eval-node24@sha256:ffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff
  network: none
  memoryMb: 1024
  cpu: 1
  timeoutSec: 600
checker:
  kind: command
  run: sh checker/run.sh
  timeoutSec: 120
budget:
  maxCostUsd: 0.6
  maxToolCalls: 60
source:
  kind: authored
  author: ethos-seed-d2
```

The canary comment is required in built-in tasks (`lintCanary`).

## Checker kinds {#checker-kinds}

| Kind | `run` holds | Runs where | Passes when |
|---|---|---|---|
| `command` | A shell line, usually `sh checker/run.sh`. | Checker container. | Exit `0`. The last stdout line may be `{"score": 0..1}`; otherwise the score is 1. |
| `files` | `check:` lines in the four-verb grammar: `file_exists`, `file_min_bytes`, `file_contains`, `run` (`parseChecks`, `packages/safety/groundtruth/src/checks.ts`). | Checker container. | Every line holds. |
| `state` | `json: <path>` plus the expected JSON, or `sqlite: <db>` plus a query line and the expected output. | Checker container. | The workspace file equals the expectation. |
| `answer` | JSON `{"match": "exact" \| "contains" \| "regex", "expected": "<text>"}`. | Host. | The agent's final reply matches. |
| `tool` | JSON `{"expected": "<tool>", "expectation": "called" \| "not_called", "requireOk"?: bool}`. | Host. | The executed tool calls satisfy it. |
| `rubric` | Criteria text for an LLM judge. | Host. | The judge says yes. The judge model must differ from the agent's. |
| `external` | Nothing. | The public suite's own harness. | Always fails in the local runner. |

`rubric` limitation: no judge provider is configurable yet (`packages/wiring/src/eval-run.ts`), so a rubric checker reports `infra_error` and is left out of the score.

## suite.yaml fields {#suite-fields}

| Key | Type | Required | Meaning |
|---|---|---|---|
| id | string | yes | Must equal the directory name. |
| personality | string | yes | The personality the suite evaluates. |
| version | string | yes | Part of the run fingerprint. Bump it when the task set changes. |
| categories | list of strings | yes | The categories its tasks use. |
| network | `none` or `bridge` | no, default `none` | Whether tasks may ask for `bridge`. |
| defaults.timeoutSec | number | yes | Default attempt timeout. |
| defaults.image | string | yes | Digest-pinned image, same pattern as `env.image`. |
| defaults.budget | object | yes | `maxCostUsd` and `maxToolCalls`, as in a task. |
| executableFloor | number 0 to 1 | no, default `0.8` | Share of tasks that must have a non-rubric checker. |
| executableFloorReason | string | no | Required when `executableFloor` is below `0.8`. |

## Lint rules {#lint}

`ethos eval validate` applies these to built-in suites (`validateSuite`):

- At least `executableFloor` of the tasks have a non-`rubric` checker.
- A rubric-only task has a `rubricReason`.
- An `authored` task has a `solution/` directory.
- A `command` checker's referenced files exist in the task-root `checker/`, and none escapes it.
- No `TODO-checker` text, and the canary line is present.

## Splits lock file {#splits-lock}

`evals/splits.lock.json` maps every built-in task id to `"train"` or `"heldout"`:

```json
{
  "engineer/feature/capitalize-words": "heldout",
  "engineer/bugfix/clamp-min": "train"
}
```

| Rule | Enforced by |
|---|---|
| `splitOf(id)` is `heldout` when the first byte of `sha256("ethos-eval-split-v1\0" + id)` is below 77, else `train`. | `splitOf`, `extensions/eval-harness/src/suite/split.ts` |
| Every task has an entry, every entry equals `splitOf(id)`, and an entry for a removed task is an error. | `checkSplitLock`; `ethos eval validate` |
| New ids are added by `ethos eval validate --write-lock`. | `apps/ethos/src/commands/eval.ts` |

Changing a task's split means giving it a new id.

## See also {#see-also}

- [Evaluate a personality](../how-to/evaluate-a-personality.md)
- [How eval scores are computed](../explanation/how-eval-scores-are-computed.md)
- [CLI: eval suite commands](cli/evolve-and-learn.md#ethos-eval-suite)
- [`evalSuite.*` config keys](config-yaml/learning.md#eval-suite)
