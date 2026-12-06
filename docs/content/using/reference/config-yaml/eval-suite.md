---
title: "config.yaml: eval suite keys"
description: "config.yaml evalSuite keys: nightly, weekly and monthly eval runs, SWE-bench Verified settings, the alert channel."
kind: reference
audience: user
updated: 2026-12-06
---

## Synopsis {#synopsis}

Keys that schedule and route the eval suite runs. Part of the [config.yaml reference](../config-yaml.md).

## evalSuite.* {#eval-suite}

Type: object · Default: off · Required: no

Scheduled eval suite runs: a nightly sample and a weekly full run, each recorded in `~/.ethos/evals/evals.db` and compared against the last valid weekly run. Both jobs are off by default. Absent keys take `EVAL_SUITE_DEFAULTS`, applied by `resolveEvalSuite` in [`packages/config/src/builders/eval-suite.ts`](https://github.com/ethosagent/ethos/blob/main/packages/config/src/builders/eval-suite.ts). Integers and amounts are validated as the whole string, so `3usd` is a parse error.

| Field | Type | Default | Description |
|---|---|---|---|
| `evalSuite.suites` | comma-separated ids | `engineer, researcher, reviewer` | Suites the scheduled runs cover. An empty list is a parse error. |
| `evalSuite.maxConcurrency` | integer ≥ 1 | `16` | Most attempts one run has in flight. A run spec that asks for more is cut to this (`runEvalSuiteWith`, `packages/wiring/src/eval-run.ts`). |
| `evalSuite.nightly.enabled` | boolean | `false` | Schedules the `eval-nightly` job (`systemJobSpecs`, `packages/wiring/src/system-jobs.ts`). Must be the literal `true` or `false`. |
| `evalSuite.nightly.cron` | five-field cron | `0 2 * * *` | When the nightly run fires, in the host's local time. |
| `evalSuite.nightly.samplePerPersonality` | integer ≥ 1 | `40` | Most tasks sampled per personality. The sampler lowers it when the budget cannot cover that many (`sampleTasks`, `extensions/eval-harness/src/sampler.ts`). |
| `evalSuite.nightly.budgetUsd` | number > 0 | `3` | USD cap for one nightly run. |
| `evalSuite.weekly.enabled` | boolean | `false` | Schedules the `eval-weekly` job. |
| `evalSuite.weekly.cron` | five-field cron | `0 2 * * 0` | When the weekly run fires, in the host's local time. |
| `evalSuite.weekly.attempts` | integer ≥ 1 | `2` | Attempts per task in the weekly run. |
| `evalSuite.weekly.budgetUsd` | number > 0 | `40` | USD cap for one weekly run. |
| `evalSuite.public.swebenchVerified.enabled` | boolean | `false` | Schedules the `eval-public-swebench-verified` job (`systemJobSpecs`, `packages/wiring/src/system-jobs.ts`). |
| `evalSuite.public.swebenchVerified.cron` | five-field cron | `0 4 1 * *` | When the monthly SWE-bench Verified run fires, in the host's local time. |
| `evalSuite.public.swebenchVerified.budgetUsd` | number > 0 | `100` | USD cap for one monthly run (`publicMonthlySpec`, `packages/wiring/src/eval-schedule.ts`). The effective sample is `min(sample, floor(budgetUsd / 2))`, $2 being the per-task cap; the defaults give 50 (`eval-schedule.test.ts`, 'the default config samples 50'). |
| `evalSuite.public.swebenchVerified.registry` | string | blank | Registry namespace of the instance images. Blank means the default `swebench` namespace. A registry whose token realm host differs from the registry host is refused at import (`realmUrl`, `eval-registry-digest.ts`), for example GitLab's `registry.gitlab.com`, whose realm is on `gitlab.com`. Registries with a same-host realm work: ghcr.io, quay.io, gcr.io, `*.pkg.dev`, ACR and Harbor. |
| `evalSuite.public.swebenchVerified.graderWorkers` | integer ≥ 1 | `4` | `--max_workers` of the grading harness. |
| `evalSuite.public.swebenchVerified.allowDockerSocket` | boolean | `false` | Lets SWE-bench grading mount the Docker socket, which is root-equivalent on the host. While `false`, any public run is refused (`publicSuitePreflight`, `packages/wiring/src/eval-public-suites.ts`). See [Run SWE-bench Verified](../../how-to/run-swe-bench-verified.md#the-opt-in-and-its-risk). |
| `evalSuite.public.swebenchVerified.sample` | integer ≥ 0 | `50` | Instances in each monthly run, drawn with the fixed seed `swebench-verified-monthly-v1`. `0` means every imported instance (`publicMonthlySpec`); all 500 need `budgetUsd` of at least `1000`, or the run stops at its budget. |
| `evalSuite.alert.origin.platform` | string | none | With `chatId`, the channel eval alerts go to. One without the other is a parse error. Absent means no channel. |
| `evalSuite.alert.origin.chatId` | string | none | The chat on that platform. |
| `evalSuite.alert.origin.botKey` | string | none | Which bot sends, when the platform has several. Optional. |
| `evalSuite.alert.onClean` | boolean | `false` | Also post a short summary for a clean, valid run. A run with an alert, or an invalid run, posts either way. |

```yaml
evalSuite.suites: engineer, researcher, reviewer
evalSuite.nightly.enabled: true
evalSuite.weekly.enabled: true
```

Notes:

- **The weekly run owns its day.** When `evalSuite.weekly.enabled` is `true` and the weekly cron's day-of-week field is a single number from 0 to 7, the nightly job does nothing on that weekday and its cron output says so (`nightlyYieldsToWeekly`, `packages/wiring/src/eval-schedule.ts`). Any other day-of-week field (`*`, a list, a range, a name such as `SUN`) does not skip, so the nightly run also runs that day.
- Each run's cron output is a markdown report: pass@1 with its 95% interval per suite, spend, infra error rate and any regression alert.
- **The alert channel gets a short message, not the report.** With `evalSuite.alert.origin` set, a run with a regression alert posts one block per alerted suite; an invalid run posts one line per invalid suite naming its cause; a clean run posts only with `evalSuite.alert.onClean: true` (`runScheduledEval`, `apps/ethos/src/lib/eval-cron.ts`). The full report stays in the cron output. The bot is `botKey` if set, otherwise the platform's only bot; a missing bot, or several bots and no `botKey`, refuses the delivery and records it as the job's `lastError` (`createCronDeliver`, `apps/ethos/src/lib/cron-deliver.ts`).
- **Under `ethos serve` nothing is posted.** `serve` runs no channel adapters, so its scheduler has no delivery path and eval alerts are only written to the cron output file. Run `ethos gateway` or `ethos boot` for channel delivery.
- **Monthly runs never alert.** The `eval-public-swebench-verified` job posts a summary that says the run was scored but not compared (`runScheduledEval`, `apps/ethos/src/lib/eval-cron.ts`; text built by `renderCleanSummary`, `extensions/eval-harness/src/report.ts`; `apps/ethos/src/__tests__/eval-cron.test.ts`).
- Each alert is also written to observability as an `eval.regression` event.
- Both runs spend real model money, up to their budget caps.
- These keys are operator settings in `config.yaml`. They are not fields of `PersonalityConfig`.

## See also {#see-also}

- [config.yaml reference](../config-yaml.md): the index of every section and its page.
- [config.yaml: learning and evolver keys](learning.md): the other scheduled learning jobs.
