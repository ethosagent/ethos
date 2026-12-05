---
title: "Why does an eval score come with an interval and a baseline?"
description: "How eval suites compute pass@1, pass@k, Wilson and bootstrap intervals, paired deltas, flaky and saturated tasks, regression alerts and the held-out split."
kind: explanation
audience: user
slug: how-eval-scores-are-computed
updated: 2026-12-05
---

## Context

A single number such as "74% pass" invites a wrong conclusion. Ask whether 74% is worse than last week's 78% and the honest answer depends on how many tasks ran, how noisy each one is, and whether anything besides the code changed. An eval suite exists to answer "did my [personality](../../getting-started/glossary.md#personality) (the directory of files that decides an agent's role, tools and voice) get worse?" without crying wolf on noise or sleeping through a real drop.

So every score ships with an interval, every comparison is paired task by task, and every run records the configuration it ran under. This page explains why each piece exists. To run a suite, see [Evaluate a personality](../how-to/evaluate-a-personality.md). For field-level definitions, see [Eval task format](../reference/eval-task-format.md).

## Discussion

### pass@1 and pass@k

An attempt ends as `pass`, `fail`, `timeout`, `budget_exceeded`, `infra_error` or `agent_error` (`AttemptOutcome`, `extensions/eval-harness/src/suite-runner.ts`). Everything except `pass` and `infra_error` counts as a fail, including an agent that threw.

pass@1 for a task is its passes over its scored attempts. A suite's pass@1 is the mean of those per-task rates, so a task with two attempts weighs the same as a task with one (`pass1WithCi`, `extensions/eval-harness/src/score.ts`).

With n attempts and c passes, pass@k is the chance that at least one of k attempts, drawn from the n, passes: `1 − C(n−c, k) / C(n, k)`. pass^k is the chance that all k pass: `C(c, k) / C(n, k)` (`passAtK`, `passHatK`, `stats.ts`). Both appear only when every scored task has at least 2 attempts, which is what the weekly run (2 attempts) provides.

| n | c | pass@1 | pass@2 | pass^2 |
|---|---|---|---|---|
| 4 | 1 | 0.25 | 0.50 | 0 |
| 4 | 3 | 0.75 | 1 | 0.50 |

pass@k rewards a task that can be solved. pass^k rewards a task that is solved every time. A flaky task scores well on the first and poorly on the second.

### The Wilson interval, for one attempt per task

When every task has exactly one attempt, the passes are independent coin flips, and the score gets a Wilson 95% interval (`wilson`, `stats.ts`). Take 30 passes in 40 tasks, a pass@1 of 75%. The interval is 59.8% to 85.8%, not 75% flat. With 300 passes in 400 tasks the same rate narrows to 70.5% to 79.0%.

Wilson, not the textbook normal approximation, because the normal interval under-covers with few tasks and rates near 0 or 1. This is why the nightly sample, one attempt on a subset, prints a wide interval, and why you should not read much into a one-point move there.

### The task-clustered bootstrap, for repeats

With two or more attempts per task, attempts of one task are not independent: a hard task is hard both times. Treating them as 400 independent trials would make the interval look too tight. So the suite resamples whole tasks, keeps each task's attempts together, repeats this 10,000 times (`BOOTSTRAP_RESAMPLES`), and takes the 2.5th and 97.5th percentiles of the resampled means. The seed is the run's, so the same data prints the same interval.

### The paired bootstrap, for comparing runs

Comparing two runs by laying their intervals side by side throws away the best information: both runs saw the same tasks. The comparison instead takes each shared task's rate in run B minus its rate in run A, averages those differences, and bootstraps that average (`pairedDiff`, `stats.ts`). Task difficulty cancels out, so the paired interval is far tighter than two independent ones.

Worked case (illustrative numbers): 100 tasks shared by both runs, 80% before and 76% now. The delta is −4.0 points with a 95% interval of −8.0 to −1.0. Both bounds are below zero, so the drop is unlikely to be noise. `ethos eval compare` and the Compare control in Lab print exactly this, plus the fingerprint fields that changed.

### Flaky, saturated and retired tasks

A task's status lives in `eval_task_status` and only `analyzeRun` writes it (`extensions/eval-harness/src/analyze.ts`). Only a weekly run changes a status, because the rules need repeated attempts of one task.

| Status | Becomes this when | Effect |
|---|---|---|
| `flaky` | Its attempts disagree (some pass, some fail) in at least 2 of the last 4 valid weekly runs under one fingerprint. | Reported in its own column. Left out of scores, comparisons and alerts. |
| back to `active` | Its attempts agree (all pass or all fail) in 4 consecutive valid weekly runs. | Counts again. |
| `saturated` | Every attempt passed in each of the last 6 valid weekly runs, across at least 2 distinct provider and model pairs. | Dropped from the nightly sample, kept in weekly runs. |
| `retired` | Set outside `analyzeRun`; the analyzer only preserves it. | Left out of the sample, scores and comparisons. Nothing in the code sets it today. |

Thresholds are the constants `FLAKY_WINDOW` (4), `FLAKY_MIN_DISAGREEMENTS` (2), `FLAKY_RESTORE_RUNS` (4), `SATURATED_WINDOW` (6) and `SATURATED_MIN_MODELS` (2) in `analyze.ts`.

### The alert rule

A regression alert compares a nightly or weekly run with the last valid weekly run of the same suite, over the tasks both ran, flaky and retired tasks excluded (`regressionSeverity`, `analyze.ts`).

| Severity | Fires when |
|---|---|
| soft | The paired 95% interval's upper bound is below 0 **and** the delta is −3 points or worse. |
| hard | The delta is −10 points or worse, whatever the interval. |

The illustrative case above (−4.0, interval −8.0 to −1.0) is a soft alert. A −2 point delta with the same interval is not: the drop is real but small. Float slack of 1e-9 keeps a delta of exactly −3 points counting.

Only `nightly` and `weekly` triggers raise alerts. A run from `ethos eval suite run` (trigger `cli`) or the web Run suite button (trigger `api`) is scored, and the CLI prints whether it would alert, but neither writes an alert row or posts to a channel (`analyzeRun` returns before the comparison for them, `extensions/eval-harness/src/analyze.ts`; pinned by `analyze.test.ts`, "an ad hoc cli run writes no alert"). An ad hoc run with a different `--model` would otherwise page you for a change you asked for. Without a valid weekly baseline there is nothing to compare, so the first weekly run never alerts.

An alert names the categories that fell the most (up to 3) and the fingerprint fields that changed, so "model changed" and "nothing changed" read differently.

### Infra errors and coverage {#budgets-and-coverage}

An `infra_error` means the host failed: Docker, an image pull, a crashed checker, or a rubric checker with no judge. It is retried up to 2 times, after 5 s and 30 s. When only the checker failed, only the checker runs again, on the same workspace. When the agent's turn failed, the whole attempt runs again, but only if the run budget still admits it; otherwise the run stops on its budget (`SuiteRunner.runAttemptWithRetries`, pinned by `suite-runner.test.ts`). If it still fails, it is excluded from the score and always counted and shown.

A suite is invalid when its run `failed` (a cancelled web run is recorded as `failed`), when more than 5% of its attempts are `infra_error`, when it has no attempt, or when fewer than 80% of its planned attempts ran (`suiteStatus`, `score.ts`). An invalid suite is skipped by trend, status updates and alerts. A run that stops on its budget with under 80% coverage is invalid for the same reason. Coverage keeps a cheap, half-finished run from posing as a score.

Three caps bound spend. A task's `budget.maxCostUsd` aborts one attempt with outcome `budget_exceeded`. A run's `--budget` stops new attempts and the run ends `budget_stopped`. The personality's own `budgetCapUsd` still applies inside the loop.

### The fingerprint

Each suite in a run records a fingerprint (`EvalFingerprint`, `fingerprint.ts`): Ethos version, git sha, provider, model, tier override, personality id and hash, toolset hash, suite version, a hash of the task set, image digests, temperature and seed policy. Its sha256 over canonical JSON is the fingerprint key. When two runs have different keys, `changed` lists the fields that differ. This is what lets a trend say "dropped from 78% to 74% after the model switch" instead of leaving you to guess.

### Held-out, and why it exists {#held-out}

About 30% of tasks are held-out: `splitOf` (`extensions/eval-harness/src/suite/split.ts`) hashes the task id, and `evals/splits.lock.json` freezes the result, with `checkSplitLock` failing on a hand edit. A personality that learns from its own evals can learn the answers. So learning reads train tasks only (`learningTasks`, `learning-export.ts`), eval attempts run in isolated homes, and `heldout-never-reaches-learning.test.ts` (`packages/wiring/src/__tests__`) pins that a held-out attempt leaves the operator's `sessions.db` untouched and that no frozen replay case names a held-out id, and held-out scores are reported separately from train. `--keep-homes` keeps train homes only: `prepareHome` in `packages/wiring/src/eval-run.ts` disposes held-out homes, pinned by `run-eval-suite.test.ts` ("keeps train homes and deletes held-out homes"). A held-out score that sits well below the train score is the signal that something overfit.

## Trade-offs

- **Wide nightly intervals.** One attempt on a sample cannot resolve small changes. The nightly job is a smoke alarm, the weekly run is the measurement.
- **A paired rule needs a baseline.** No valid weekly run, no alert.
- **Held-out is not secret.** Held-out prompts sit in the repo, so a model provider could train on them. Nothing in code prevents that. Each built-in task carries a canary line, and held-out is always reported apart from train.
- **Flaky exclusion hides real instability.** A flaky task leaves the headline but stays visible in its own column.

## See also

- [Evaluate a personality](../how-to/evaluate-a-personality.md)
- [Eval task format](../reference/eval-task-format.md)
- [CLI: eval suite commands](../reference/cli/eval.md#ethos-eval-suite)
- [Why does a learned change need a replay before it goes live?](learning-inbox.md)
