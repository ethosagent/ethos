---
title: "Run SWE-bench Verified"
description: "Import the SWE-bench Verified public eval suite, opt in to Docker-socket grading, run it from the CLI or Lab, schedule it monthly and read the trend."
kind: how-to
audience: user
slug: run-swe-bench-verified
time: "30 min"
updated: 2026-12-06
---

## Task

Score a [personality](../../getting-started/glossary.md#personality) (a directory of files that decides the agent's tools, memory and model) on SWE-bench Verified, the public set of 500 real GitHub issues, and watch the number move month to month.

## Result

An imported `swebench-verified` suite, one graded run in `~/.ethos/evals/evals.db`, and a trend line in Lab.

## Prereqs

- Docker Desktop on macOS, running. Linux is refused for now (see [Limitations](#limitations)).
- About 30 GiB of free disk for the instance images of all 500 instances. A `--limit` import pulls fewer.
- `evalSuite.public.swebenchVerified.allowDockerSocket: true` in `config.yaml`, after you read [the risk](#the-opt-in-and-its-risk).
- Model spend. The default monthly budget is `evalSuite.public.swebenchVerified.budgetUsd` (`100`). Each task is capped at $2 (`SWEBENCH_TASK_BUDGET`, `extensions/eval-harness/src/adapters/swebench.ts`).
- An x86_64 host for speed. The instance images are x86_64 (`instanceImageName`, `extensions/eval-harness/src/adapters/swebench-import.ts`), so Apple silicon runs them emulated, which is slower and can make tests flaky.

Evaluating your own tasks instead? Use [Evaluate a personality](evaluate-a-personality.md).

## The opt-in and its risk

Grading runs the official SWE-bench harness (`swebench` v5.0.1) in a container. The harness starts one sibling container per instance, so that container gets the host's Docker socket. Mounting the socket is root-equivalent on your machine: anything in that container can start any container with any mount.

Ethos refuses until you opt in. `publicSuitePreflight` (`packages/wiring/src/eval-public-suites.ts`) throws unless `evalSuite.public.swebenchVerified.allowDockerSocket` is `true`. `runEvalSuiteWith` calls it before the run starts, so the CLI, cron and Lab refuse alike. `eval-public-preflight.test.ts` pins this.

The socket mount is built only in `swebenchBatchGrader` (`packages/wiring/src/eval-public-grader.ts`). `eval-public-grader.test.ts` ('names /var/run/docker.sock only in eval-public-grader.ts') pins that no other file names the socket. The agent's own tools never see it.

The harness container is not a sandbox against itself. Opt in only on a machine where you accept that. The [threat model](../../security/threat-model.md) lists this as out of scope.

## Steps

### 1. Opt in

Add to `~/.ethos/config.yaml`:

```yaml
evalSuite.public.swebenchVerified.allowDockerSocket: true
```

In Lab, open Settings, then Automation, expand the eval suite group, and switch on "SWE-bench Docker socket access". The same pane has "SWE-bench instances per run".

### 2. Import the dataset

```bash
ethos eval import swebench-verified --limit 20
```

```text
import: fetch
import: verify
import: parse
import: resolve 20/20
import: write
Imported 20 of 500 swebench-verified rows (revision 78f471bf655a).
```

The first full import needs no `--limit`. `--limit N` keeps the first N rows in dataset order. Add `--json` for a machine-readable summary.

The dataset is `SWE-bench/SWE-bench_Verified`, fetched at a pinned Hugging Face revision. `importPublicSuite` (`packages/wiring/src/eval-public-import.ts`) checks the file's sha256 against a constant in source before parsing. A mismatch writes nothing (`eval-public-import.test.ts`).

In Lab, open Eval, then the Suites tab. The not-imported `swebench-verified` row has an Import button, with an optional limit field.

### 3. Run it from the CLI

```bash
ethos eval suite run swebench-verified --sample 5 --attempts 1 --budget 10
```

The sample shrinks to what the budget covers at $2 per task. Without `--budget`, a CLI run takes `evalSuite.nightly.budgetUsd` (`3`, `adHocSuiteDefaults`, `packages/wiring/src/eval-schedule.ts`), which covers one instance.

Agent attempts run first, in the pool. When the pool finishes, one batch grades every patch. The output ends with the pass rate, spend and run status, as in [Evaluate a personality](evaluate-a-personality.md#2-run-a-small-sample-first).

If it refuses, the message names the missing piece. Match it in [Troubleshoot](#troubleshoot).

### 4. Run it from Lab

Open Lab, then Eval, then the Suites tab. Select `swebench-verified`, then Run suite. While the pool is finished and grading is under way, the progress panel shows "grading N attempts".

Progress shows a burst at grading time. Attempts count as done only when the harness reports them, so the bar can sit still, then jump. `SuiteRunner` records graded attempts together after the pool (`extensions/eval-harness/src/suite-runner-batch.ts`).

### 5. Schedule it monthly

```yaml
evalSuite.public.swebenchVerified.enabled: true
evalSuite.public.swebenchVerified.cron: 0 4 1 * *
evalSuite.public.swebenchVerified.sample: 50
```

The monthly run draws `sample` instances with the fixed seed `swebench-verified-monthly-v1`, so the same instances run each month and the months compare. `sample: 0` runs every imported instance. One attempt each, up to four at once, within `budgetUsd` (`publicMonthlySpec`, `packages/wiring/src/eval-schedule.ts`, pinned by `eval-schedule.test.ts`).

The effective sample is `min(sample, floor(budgetUsd / 2))`, because the sampler divides the budget by the $2 per-task cap (`sampleSize`, `extensions/eval-harness/src/sampler.ts`). The defaults give 50 (`eval-schedule.test.ts`, 'the default config samples 50'). `sample: 0` (all 500) needs `budgetUsd` of at least `1000`, or the run stops at its budget.

Monthly runs never alert. About 50 instances at one attempt give a wide interval (about ±14 points, the 95% CI at p=0.5, n=50), so an alert would be noise. The job's summary says the run was scored but not compared (`runScheduledEval`, `apps/ethos/src/lib/eval-cron.ts`; the text is built by `renderCleanSummary`, `extensions/eval-harness/src/report.ts`; pinned by `apps/ethos/src/__tests__/eval-cron.test.ts`).

### 6. Read the trend

```bash
ethos eval trend swebench-verified --last 6
```

Lab draws the same runs on the Suites tab. Read a drop of a few points as noise unless the interval excludes the previous run. A `*` marks a changed fingerprint, so a jump there is not necessarily a regression.

### 7. Reclaim disk

```bash
docker image prune -a
```

This removes every unused image, not only SWE-bench ones. Prune on a machine where that is acceptable, or remove the `swebench/sweb.eval.*` images by name. The next run pulls what it needs again.

## How grading works

1. The agent edits a copy of the repository, extracted from the instance image at its pinned digest.
2. `collectSwebenchPatch` (`extensions/eval-harness/src/adapters/swebench.ts`) runs `git diff` in that image with the workspace mounted read-only, `--network none`, against the dataset's `base_commit` (HEAD if an old import lacks it). `swebench-adapter.test.ts` ('mounts the workspace ro at /testbed…') pins the mount and network. A patch over 16 MiB is a fail, `patch too large` (`SWEBENCH_MAX_PATCH_BYTES`, `swebench-grade-edges.test.ts`).
3. After the pool, `swebenchBatchGrader` runs `python -m swebench.harness.run_evaluation` once for all patches. An empty patch is a fail, not `infra_error`: the harness lists it in `empty_patch_ids` (`checkerResultsFromRunReport`, `swebench-grade-edges.test.ts`).
4. An attempt the harness could not grade is re-graded once (`MAX_BATCH_REGRADES = 1`, `suite-runner-batch.ts`), then recorded `infra_error`.
5. After each batch, containers named `sweb.eval.*` for that run are removed. Each is tried even when one fails (`isSiblingOf`, `eval-public-grader.ts`; `eval-public-grader.test.ts`).
6. If you cancel during the pool, ungraded attempts are recorded `infra_error` with `not graded: run cancelled` (`NOT_GRADED_CANCELLED`). No command resumes a run: `runEvalSuite` mints a new run id each time, so a new run pays for its attempts again.

## Limitations

| Limitation | Effect |
|---|---|
| The harness image is not published yet. `SWEBENCH_HARNESS_IMAGE` is a placeholder digest until a release runs `.github/workflows/docker-publish.yml` and a follow-up commit pins the real one. | Import and grading both refuse (`assertHarnessImagePublished`, `eval-public-import.ts`). |
| Linux is not supported. | `publicSuitePreflight` refuses on Linux (`eval-public-preflight.test.ts`, 'refuses Linux'). The harness runs as root without capabilities and cannot write your grading directory. |
| Only the default local Docker socket works. | A `DOCKER_HOST` other than `unix:///var/run/docker.sock` is refused. Rootless, colima and remote Docker are out. |
| The agent runs on the digest-pinned instance image. The harness grades with the tag-form image. | A retag between import and grading can make the two environments differ. No code detects it. |
| A `.gitattributes` filter driver in the repository can change the collected diff. | Ethos sets `core.attributesFile=/dev/null`, which does not stop the repo's own `.gitattributes`. |
| A `git stash` by the agent hides its changes. | The patch is a diff of the working tree, so stashed work is lost from the patch. |
| A crash during grading loses ungraded attempts. | No on-disk queue exists, and no command resumes a run. A new run pays for its attempts again. |
| A non-default docker socket is refused through `DOCKER_HOST` but accepted through a `unix://` docker context. | A bind-mount source resolves on the daemon host. Under Docker Desktop and colima that is the VM, where `/var/run/docker.sock` is the daemon's own socket, so grading's socket mount works whatever your macOS host has at that path. The remaining gap is the inconsistency: `DOCKER_HOST` set to another socket is refused, while a `unix://` context at another socket passes. A tcp or ssh context is refused (`assertLocalDockerContext`, `eval-public-suites.ts`; `eval-public-preflight.test.ts`, 'refuses a remote docker context endpoint…'). |
| A custom `registry` whose token realm host differs from the registry host is refused at import. | `realmUrl` (`eval-registry-digest.ts`; `eval-registry-digest.test.ts`, 'refuses a registry whose realm host differs') allows the registry host and, for Docker Hub, `auth.docker.io`. GitLab (`registry.gitlab.com`, realm on `gitlab.com`) is refused. ghcr.io, quay.io, gcr.io, `*.pkg.dev`, ACR and Harbor use a same-host realm and work. |
| A re-import during a run is refused only in the same process. | `importPublicSuite` refuses while a run of the suite is in progress (`refuseDuringRun`, `eval-public-import.ts`, over `eval-public-runs.ts`; `eval-public-import.test.ts`). The CLI and the web service are separate processes, so an import in one during a run in the other still replaces `harness-dataset.json`. |
| The 16 MiB cap is per patch, not per batch. | `SWEBENCH_MAX_PATCH_BYTES` bounds each patch, but pending patches stay in host memory until batch grading: about 800 MiB at the default sample of 50, about 8 GiB at `sample: 0` (all 500). |

## Verify

```bash
ethos eval suite list
```

```text
SUITE              PERSONALITY  TASKS                  PERSONALITY STATE  SOURCE
swebench-verified  engineer     0 train · 20 held-out  installed          public
```

Every task is held out, so Lab's Tasks table shows ids, category and difficulty only (`heldoutRow`, `packages/wiring/src/eval-tasks.ts`). A finished run appears in `ethos eval trend swebench-verified`.

## Troubleshoot

| Symptom | Cause | Fix |
|---|---|---|
| "SWE-bench grading mounts the Docker socket, which is root on this host" | `allowDockerSocket` is `false`. | Read [the risk](#the-opt-in-and-its-risk), then set it to `true`. |
| "suite swebench-verified is not imported" | No import exists. | Run `ethos eval import swebench-verified`. |
| A message about the harness image digest | The placeholder digest is still in source. | Wait for the follow-up release that pins it. |
| "SWE-bench grading is not supported on Linux yet" | Linux grading is a follow-up. | Run on macOS with Docker Desktop. |
| "DOCKER_HOST is ..." | A non-default Docker endpoint. | Unset `DOCKER_HOST`. |
| Attempts end `infra_error` with `not graded: run cancelled` | You cancelled before grading. | Start a new run. |

## See also

- [Evaluate a personality](evaluate-a-personality.md)
- [`evalSuite.*` config keys](../reference/config-yaml/eval-suite.md#eval-suite)
- [`ethos eval import`](../reference/cli/eval.md#ethos-eval-import)
- [Threat model](../../security/threat-model.md)
