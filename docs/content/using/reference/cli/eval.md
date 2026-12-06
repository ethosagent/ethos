---
title: "CLI: eval suite commands"
description: "ethos eval import, suite list and run, trend, compare and validate: flags, defaults and exit codes."
kind: reference
audience: user
updated: 2026-12-06
---

## Synopsis {#synopsis}

Commands that run graded eval suites and read their results. Part of the [CLI reference](../cli.md). The older `ethos eval run` and `ethos eval local` are in [batch, eval, evolve, learning and plugin commands](evolve-and-learn.md#ethos-eval).

## ethos eval suite {#ethos-eval-suite}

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

## ethos eval import {#ethos-eval-import}

Fetch, verify and cache a public eval suite's dataset so `ethos eval suite run` can run it. The only suite id is `swebench-verified`. Source: `apps/ethos/src/commands/eval-import.ts` and `importPublicSuite` in `packages/wiring/src/eval-public-import.ts`. Walkthrough: [Run SWE-bench Verified](../../how-to/run-swe-bench-verified.md).

```bash
ethos eval import <suite-id> [--limit N] [--json]
```

| Flag | Value | Default | Description |
|---|---|---|---|
| `<suite-id>` | `swebench-verified` | required | Exactly one id. |
| `--limit N` | integer ≥ 1 | every row (500) | Keep the first N rows in dataset order. |
| `--json` | flag | off | Print one JSON document; progress lines go to stderr. |

The command downloads the dataset at a pinned Hugging Face revision and checks its sha256 before parsing, so a mismatch writes nothing (`eval-public-import.test.ts`). It then resolves each instance image to a digest and writes the cache under `~/.ethos/evals/cache/swebench-verified/<revision>/`. It exits `0` on success and `2` on a usage, config or network error (`exitConfigError`, `apps/ethos/src/lib/eval-output.ts`). A placeholder harness image digest also exits `2` until a release pins the real one (`assertHarnessImagePublished`).

### Exit codes {#ethos-eval-suite-exit-codes}

| Code | `suite run` | `validate` | `trend`, `compare`, `list` |
|---|---|---|---|
| `0` | Valid run, no would-be alert. | Everything passes. | Success. |
| `1` | The run would raise an alert (a soft or hard regression against the weekly baseline). | The bank has errors. | Not used. |
| `2` | Invalid run (over 5% infra errors, or under 80% of planned attempts), or a usage or config error. | A usage error, or `--docker` infra errors over 5% of graded tasks. | A usage error, or an unknown run id. |

`ethos status` and the weekly digest carry one eval line for scheduled runs (nightly and weekly) only.

## Examples {#examples}

```bash
ethos eval suite run engineer --sample 5 --budget 1
ethos eval trend engineer --last 5
ethos eval compare <run-a> <run-b> --json
```

## See also {#see-also}

- [Evaluate a personality](../../how-to/evaluate-a-personality.md)
- [How eval scores are computed](../../explanation/how-eval-scores-are-computed.md)
- [Eval task format](../eval-task-format.md)
- [Run SWE-bench Verified](../../how-to/run-swe-bench-verified.md)
- [CLI reference](../cli.md)
