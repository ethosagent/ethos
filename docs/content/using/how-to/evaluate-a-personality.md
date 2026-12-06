---
title: "Evaluate a personality"
description: "Run an eval suite against a personality from the CLI or Lab, read the trend, alerts and Compare, schedule nightly and weekly runs, and add a task."
kind: how-to
audience: user
slug: evaluate-a-personality
time: "20 min"
updated: 2026-12-06
---

## Task

Score a [personality](../../getting-started/glossary.md#personality) (the directory of files that decides an agent's role, tools and voice) against a bank of graded tasks, then watch that score over time.

## Result

You get a pass@1 score with a 95% interval per suite, a trend across runs, and a regression alert in your chat channel when a scheduled run scores clearly lower than the last weekly run. How the numbers are computed: [How eval scores are computed](../explanation/how-eval-scores-are-computed.md).

## Prereqs

- `ethos` on `PATH` (Node 24+). Run `ethos --version` to confirm.
- Docker running. Every attempt runs its tools in a container and its checker in a second one. The runner probes with `docker info`; with Docker down the run refuses and says so.
- A configured provider for the personality's model.
- The repo checkout, for the built-in suites in `evals/suites/<suite-id>/` (`engineer`, `researcher`, `reviewer`). Your own suites go in `~/.ethos/evals/suites/<suite-id>/`.

## Steps

### 1. List the suites

```bash
ethos eval suite list
```

Example output (your counts differ):

```
SUITE       PERSONALITY  TASKS                      PERSONALITY STATE  SOURCE
engineer    engineer     140 train · 70 held-out    installed          repo
```

A suite whose personality is not installed refuses to run.

### 2. Run a small sample first

```bash
ethos eval suite run engineer --sample 5 --budget 1
```

```
Running engineer (split all, 1 attempt, budget $1)
  10/10 attempts
```

Then the run report prints. `--sample N` draws N tasks per personality with a fixed seed, so a repeat run draws the same tasks. The full flag list is in the [CLI reference](../reference/cli/eval.md#ethos-eval-suite).

Use `all` to run every suite in `evalSuite.suites`.

### 3. Run from Lab instead

Open Lab, then Eval, then the Suites tab. Pick a suite and select Run suite. A dialog shows split, attempts, sample, concurrency and the budget ("This run can spend up to $X"). Select Start run. A progress panel shows attempts and spend, with Cancel run. A cancelled run is recorded as `failed` and shown as cancelled.

Web runs use trigger `api`. They are scored and compared with the weekly baseline but never raise an alert (trigger gate: `analyzeRun`, `extensions/eval-harness/src/analyze.ts`; pinned by `analyze.test.ts`, "an ad hoc cli run writes no alert").

### 4. See the tasks

Open Lab, then Eval, then the Suites tab, and pick a suite. Its Tasks table lists every task with its id, category, difficulty, split, grader kind and the outcomes of the last five runs (a mark and a word for each: pass, fail, infra error, budget stopped). The header shows the counts as `ethos eval suite list` prints them, for example "152 train · 58 held-out". Narrow the table by split, category, difficulty or grader kind, or search by id.

- Select a train row (or press Enter on it) to open its drawer: the prompt and any follow-up turns, the image with a short digest, network, memory, CPU and timeout, the budget, the grader kind and timeout, the fixture file names, and whether a solution exists. The drawer also says how an attempt runs: a fresh home, the fixture copied into the workspace, the agent in its container under those limits, then the grader in a separate read-only container with no network.
- A held-out row opens a drawer that says the task is hidden. Only its id, category, difficulty and outcomes are shown. The server never sends a held-out task's prompt, checker or fixture, so it cannot leak into learning (`packages/wiring/src/eval-tasks.ts`; pinned by `eval-tasks.test.ts`, "redaction").
- A grader's script and command are not shown for any task. The checker's kind and timeout are.

### 5. Read the trend, alerts and Compare

```bash
ethos eval trend engineer --last 5
```

```
engineer: last 3 valid runs, newest first
  2026-12-04 02:00  run-b  weekly   74.0%  (95% CI 66.1–80.6%)  flaky 2  completed  * changed: model
  2026-11-27 02:00  run-a  weekly   78.5%  (95% CI 70.9–84.4%)  flaky 1  completed
latest alert: soft −4.5 pts in run-b vs run-a
```

- A `*` marks a run whose configuration differs from the run before it, and names the fields that changed (`model`, `provider`, `personalityHash`, `ethosVersion`, image digests).
- Lab draws the same runs as a chart with those markers, and the latest alert beside it.
- To see where a drop came from, pick a baseline and a compared run under Compare in Lab, or run:

```bash
ethos eval compare run-a run-b
```

```
run-b vs run-a
engineer: 78.5% → 74.0% on 190 shared tasks
  Δ −4.5 pts [−8.0, −1.0]
  changed: model
```

### 6. Turn on the schedules and the alert channel

Open Settings, then Automation, then Eval suite.

1. Pick the suites to run.
2. Switch on Nightly eval and, if you want the full run, Weekly eval. Both are off by default.
3. Set the budgets. Defaults: nightly $3, weekly $40.
4. Under Alert destination, pick the platform and chat that receive alerts. Alert bot is optional.
5. Save the page.

The keys and defaults are in the [`evalSuite.*` reference](../reference/config-yaml/eval-suite.md#eval-suite). A serving process (`ethos serve`, `ethos gateway start`, `ethos boot`) creates the `eval-nightly` and `eval-weekly` cron jobs. Only nightly and weekly runs raise alerts. The nightly job skips the day the weekly run fires, when the weekly cron's day-of-week field is a single number (`nightlyYieldsToWeekly`, `packages/wiring/src/eval-schedule.ts`). `ethos status` and the weekly digest carry one eval line for scheduled runs.

### 7. Add a task

1. Copy a task directory from `evals/suites/<suite-id>/tasks/` into `~/.ethos/evals/suites/<suite-id>/tasks/<slug>/`.
2. Edit `task.yaml`, `fixture/`, `checker/` and `solution/`. Field meanings: [Eval task format](../reference/eval-task-format.md).
3. Keep `id` as `<personality>/<category>/<slug>`. It never changes after the first run, because the id decides the split.

For a built-in suite, check the layout and the splits lock:

```bash
ethos eval validate engineer
```

Add `--write-lock` to record the new task's split in `evals/splits.lock.json`, and `--docker` to run each checker against the untouched fixture (must fail) and the solution (must pass).

## Budgets

Three caps bound spend: per attempt, per run and per personality. See [Budgets and coverage](../explanation/how-eval-scores-are-computed.md#budgets-and-coverage).

## Train and held-out

About 30% of tasks are held-out and never reach learning. See [Held-out, and why it exists](../explanation/how-eval-scores-are-computed.md#held-out).

## Verify

- `ethos eval suite run engineer --sample 5` exits `0`, and the report lists a pass@1 with an interval.
- `ethos eval trend engineer` lists the run.
- Exit `1` means the run would raise an alert. Exit `2` means an invalid run (infra errors over 5% or under 80% coverage) or a config error.

## Troubleshoot

| Symptom | Cause | Fix |
|---|---|---|
| The run refuses with a Docker message | `docker info` failed | Start Docker, then re-run. |
| Every attempt is `infra_error` | The task image cannot be pulled. The built-in suites carry a placeholder image digest until `docker-publish` runs (comment at the top of `evals/suites/engineer/suite.yaml`). | Publish the image and pin its real digest in `suite.yaml` and each `task.yaml`. |
| A rubric task reports `infra_error` | No judge provider is configurable yet (`packages/wiring/src/eval-run.ts`), so `resolveRubricJudge` reports infra, not a fail. | None yet. Prefer `command`, `files`, `state`, `answer` or `tool` checkers. |
| The web run says a run is already in progress | One web-started run at a time, per web-api process. | Wait for it or select Cancel run. |
| A web run stays `running` after a restart | A web-api restart loses the in-memory run; its `eval_runs` row stays `running` (`apps/web-api/src/services/eval-suite.service.ts`). | Start a new run. The old row is not cleaned up. |
| SWE-bench Verified does not run on schedule | `evalSuite.public.swebenchVerified.enabled` is `false`, or the suite is not imported, or the run was refused. | See [Run SWE-bench Verified](run-swe-bench-verified.md#troubleshoot). |
| No alert after a drop | Only nightly and weekly runs raise alerts, and only against a valid weekly baseline. `ethos eval suite run` and web runs never write an alert (`analyzeRun` returns before the comparison for triggers other than nightly and weekly). | Enable the schedules and let one weekly run finish to create the baseline. |

## See also

- [How eval scores are computed](../explanation/how-eval-scores-are-computed.md)
- [Eval task format](../reference/eval-task-format.md)
- [Run SWE-bench Verified](run-swe-bench-verified.md): the public suite, its Docker-socket opt-in and the monthly run
- [`evalSuite.*` config keys](../reference/config-yaml/eval-suite.md#eval-suite)
- [Qualify a local model](qualify-a-local-model.md)
