---
title: "config.yaml: learning and evolver keys"
description: "config.yaml learning replay, nightly pass, evolver and eval suite keys."
kind: reference
audience: user
updated: 2026-12-04
---

## Synopsis {#synopsis}

Keys that schedule learning and evolution jobs. Part of the [config.yaml reference](../config-yaml.md).

## learningReplay.* {#learning-replay}

Type: object · Default: every field at its default below · Required: no

Settings for the replay that measures a learned skill or Expression change against frozen past tasks before it can go live. Absent keys take `LEARNING_REPLAY_DEFAULTS`, applied by `resolveLearningReplay` in [`packages/config/src/builders/learning.ts`](https://github.com/ethosagent/ethos/blob/main/packages/config/src/builders/learning.ts). Every number is validated as the whole string, so a value with trailing text (`8 cases`, `0.5usd`) is a parse error, not the leading number.

| Field | Type | Default | Description |
|---|---|---|---|
| `learningReplay.enabled` | boolean | `true` | `false` stops replay running at all: the nightly pass skips its `replay` step and `ethos learning replay <id>` refuses with `replay_unavailable`. It does not let anything go live unmeasured. A candidate with no verdict is never auto-promoted, so every candidate waits for a human, who must give a reason to approve it. Any value other than the literal `true` reads as `false`. |
| `learningReplay.maxCases` | integer ≥ 3 | `8` | Cases replayed per candidate, at most 3 of them target cases. A value below 3 is a parse error: a replay of fewer than 3 cases can never reach a `pass` verdict. Values above 8 are clamped to 8 (`MAX_REPLAY_CASES`, `extensions/learning-inbox/src/replay.ts`). |
| `learningReplay.maxCostUsd` | number > 0 | `0.50` | Replay-loop spend per candidate, in USD. A run that crosses it stops and scores `incomplete`, so the candidate cannot auto-promote. Written as digits with an optional decimal part (`0.5`, `2`). Grader calls are not counted against it. |
| `learningReplay.maxCandidatesPerRun` | integer ≥ 1 | `5` | Candidates one nightly run replays, across all personalities together, oldest first. The rest wait for the next run. |

```yaml
learningReplay.enabled: true
learningReplay.maxCases: 8
learningReplay.maxCostUsd: 0.50
learningReplay.maxCandidatesPerRun: 5
```

Notes:

- Replay measures approach, not answers. Tools are stubbed in a dry run, so a replay scores tool choice, arguments, voice and approach, but not whether an answer that depends on real tool output got better. A `pass` is not proof the change improved answers.
- Replay runs real models and costs money on every candidate it measures, for both the baseline arm and the candidate arm.
- See [Why does a learned change need a replay before it goes live?](../../explanation/learning-inbox.md) for the verdict rules and when a `pass` promotes on its own.

## nightlyPass.* {#nightly-pass}

Type: object · Default: off · Required: no

The scheduled nightly learning pass. When enabled, a serving process (`ethos serve`, `ethos gateway start`, `ethos boot`) creates a `nightly-pass` cron job (`systemJobSpecs`, [`packages/wiring/src/system-jobs.ts`](https://github.com/ethosagent/ethos/blob/main/packages/wiring/src/system-jobs.ts)). The pass freezes new replay cases, drafts skill and Expression candidates, and replays `pending_replay` candidates. `ethos nightly run [<id>]` runs the same pass once, on demand, whatever this key says.

| Field | Type | Default | Description |
|---|---|---|---|
| `nightlyPass.enabled` | boolean | `false` | Schedule the pass. Any value other than the literal `true` reads as `false`. |
| `nightlyPass.cron` | cron expression | `0 3 * * *` | When the pass fires. Only meaningful when `enabled` is `true`. |

```yaml
nightlyPass.enabled: true
nightlyPass.cron: 0 3 * * *
```

Notes:

- **Off by default means candidates are not replayed on a schedule.** A draft from the post-turn fork, `skill_propose`, `ethos evolve` or `ethos personality evolve` sits in `pending_replay` until `ethos learning replay <id>` or `ethos nightly run` measures it, or a human approves it with a reason. `autoApprove` and `skill_evolution.promotion: auto` do not skip this wait: nothing promotes itself without a `pass` replay.
- **With it off, no new cases are frozen on a schedule.** The pass freezes up to 10 cases per personality per run. Without regression cases in the pool, a replay scores `incomplete` for too few cases, and the candidate waits for a human.
- The schedule only fires while a serving process runs. `ethos chat` alone runs no cron.
- How many candidates one run replays, and what each may spend, are [`learningReplay.*`](#learning-replay) settings.

## evolver.cron_enabled {#evolver-cron-enabled}

Type: boolean · Default: `false`

When `true`, a serving process (`ethos serve`, `ethos gateway start`, `ethos boot`) creates a `skill-evolver` cron job that runs `ethos evolve run --quiet` on the schedule defined by [`evolver.schedule`](#evolver-schedule) (`systemJobSpecs`, [`packages/wiring/src/system-jobs.ts`](https://github.com/ethosagent/ethos/blob/main/packages/wiring/src/system-jobs.ts)). `false` removes the job the next time a serving process starts.

```yaml
evolver.cron_enabled: true
```

## evolver.schedule {#evolver-schedule}

Type: string (5-field cron expression) · Default: `"0 3 * * *"`

Controls when the evolve cron fires. Only meaningful when [`evolver.cron_enabled`](#evolver-cron-enabled) is `true`.

```yaml
evolver.schedule: 0 3 * * *
```

Notes:

- The schedule only fires while a serving process runs. `ethos chat` alone runs no cron.
- Each run drafts for the default `personality` in this file, and submits every draft to the learning inbox as a candidate. None goes live without a `pass` replay or a human approval; see [Why does a learned change need a replay before it goes live?](../../explanation/learning-inbox.md).
- Per-personality skill evolution keys (`skill_evolution.enabled`, `promotion`, `scope` and the rest) live in the [personality config.yaml](../personality-yaml.md#skill-evolution), not here. The evolver cron does not read `skill_evolution.enabled`: that key gates the post-turn fork and the nightly skill drafter.

## evolution.* {#evolution}

Type: object · Default: off · Required: no

Harness evolution: a search over a personality's own SOUL.md, toolset and config that scores each variant against frozen tasks. Opt-in. Absent keys take `EVOLUTION_DEFAULTS`, applied by `resolveEvolution` in [`packages/config/src/builders/evolution.ts`](https://github.com/ethosagent/ethos/blob/main/packages/config/src/builders/evolution.ts). Integers and numbers are validated as the whole string, so `5 runs` is a parse error.

| Field | Type | Default | Description |
|---|---|---|---|
| `evolution.enabled` | boolean | `false` | Turns harness evolution on. While `false`, `ethos harness` commands refuse with `CONFIG_INVALID` (`evolutionGate`, `packages/wiring/src/harness.ts`). Must be the literal `true` or `false`. |
| `evolution.personalities` | comma-separated ids | none | The personalities that take part. An id not listed is refused by `evolutionGate`. Built-in personalities are refused even when listed (`evolutionGate` with `personalityKind`, the registry's `builtin` flag that `requireMutable` also reads). |
| `evolution.evalMode` | `dry` or `sandbox` | `dry` | How a variant is run. `dry` stubs tool execution. `sandbox` runs the built-in `terminal`, `run_code`, `run_tests` and `lint` in the personality's sandbox and stubs the rest; a run refuses unless that sandbox's attestation is strict (`applySandboxEval`, `packages/wiring/src/variant-sandbox.ts`). Only a backend that itself attests strict passes today. |
| `evolution.mutatorModel` | string | blank | Model alias or role that proposes mutations. Blank uses the default model. |
| `evolution.maxGenerations` | integer ≥ 1 | `5` | Generations one run searches. |
| `evolution.childrenPerGeneration` | integer ≥ 1 | `2` | Variants proposed per generation. |
| `evolution.smokeTasks` | integer ≥ 1 | `5` | Tasks a child must pass before it is scored on the full train set. |
| `evolution.maxTrainTasks` | integer ≥ 1 | `40` | Train tasks used per scoring. |
| `evolution.maxCostUsdPerGeneration` | number > 0 | `2` | USD spend cap per generation. |
| `evolution.maxCostUsdPerRun` | number > 0 | `10` | USD spend cap per run. |
| `evolution.patience` | integer ≥ 1 | `3` | Generations without improvement before the run stops. |
| `evolution.heldout.perRun` | integer ≥ 1 | `2` | Contenders scored on the held-out set per run. |
| `evolution.heldout.maxQueriesPerVersion` | integer ≥ 1 | `20` | Held-out queries allowed per suite version, so the held-out set is not worn out by repeated looks. |
| `evolution.heldout.minDelta` | number 0 to 1 | `0.03` | Score a contender must beat the live version by on the held-out set. |
| `evolution.heldout.minVerifiedShare` | number 0 to 1 | `0.7` | Share of held-out passes that must be verified. While held-out tasks have no verifier, no contender can win at the default; set `0` to allow unverified promotions (the inbox digest then says `unverified held-out`). Enforced by `wins` in `extensions/harness-evolution/src/heldout.ts`. |
| `evolution.heldout.maxCostRatio` | number > 0 | `1.25` | Most the contender may cost per pass, as a multiple of the live version. |

```yaml
evolution.enabled: true
evolution.personalities: coder, sage
evolution.evalMode: dry
evolution.maxGenerations: 5
evolution.heldout.minDelta: 0.03
```

Notes:

- **Nothing goes live from a search.** A variant can be sent to the learning inbox only with a recorded held-out win (`no_heldout_win` refusal in `submitContender`, `extensions/harness-evolution/src/promotion.ts`). It then needs a human to approve it with `ethos learning approve <id> --override "<reason>"`; the command is printed by `packages/wiring/src/harness.ts`. The walkthrough is [Evolve a personality](../../how-to/evolve-a-personality.md); the commands are in [CLI: ethos harness](../cli/harness.md).
- Variants are scored in isolation. They are not written to the live personality directory.
- These keys are operator settings in `config.yaml`. They are not fields of `PersonalityConfig`.
- The search spends real model money. The two cost caps stop a generation or a run that crosses them.

## experience.* {#experience}

Type: object · Default: off · Required: no

The experience flywheel: it reflects on past turns and keeps a per-personality playbook of lessons. Opt-in. Absent keys take `EXPERIENCE_DEFAULTS`, applied by `resolveExperience` in [`packages/config/src/builders/experience.ts`](https://github.com/ethosagent/ethos/blob/main/packages/config/src/builders/experience.ts). Integers and numbers are validated as the whole string, so `3 runs` is a parse error.

| Field | Type | Default | Description |
|---|---|---|---|
| `experience.enabled` | boolean | `false` | Turns the flywheel on. Must be the literal `true` or `false`. |
| `experience.personalities` | comma-separated ids | none | The personalities that take part. A personality not listed is skipped even when `enabled` is `true` (`experienceEnabledFor`). |
| `experience.promotion` | `review` or `auto` | `review` | Whether a proposed lesson waits for a human (`review`) or may promote itself (`auto`). `auto` also needs `evolution_approval_mode` to allow it; either setting can hold a lesson back. |
| `experience.maxReflectionsPerRun` | integer ≥ 1 | `3` | Reflections one nightly run may spend, shared across all listed personalities. |
| `experience.reflectMaxTokens` | integer ≥ 1 | `400` | Output token cap for one reflection. |
| `experience.playbookMaxChars` | integer ≥ 1 | `2000` | Size cap for a personality's playbook. |
| `experience.minConfidence` | number 0 to 1 | `0.7` | Least confidence a labelled outcome needs to count. A value from 0 up to `0.7` is accepted but raised to `0.7`, the labeller's floor, and a config notice says so. A value above `1` is a parse error. |
| `experience.model` | string | blank | Model alias for the reflector. Blank uses the nightly pass's model. |

```yaml
experience.enabled: true
experience.personalities: coder, sage
experience.promotion: review
experience.maxReflectionsPerRun: 3
experience.minConfidence: 0.8
```

Notes:

- **Changes apply on the next gateway restart**, not on the next turn.
- **A bad value fails closed.** An invalid `experience.*` value is a parse error, the same as `evolution.*` and `learningReplay.*`, so the config does not load until you fix it.
- An unknown `experience.*` key is kept verbatim when the file is rewritten.
- These keys are operator settings in `config.yaml`. They are not fields of `PersonalityConfig`.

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
| `evalSuite.public.swebenchVerified.enabled` | boolean | `false` | Read and kept, but no scheduled public run uses it yet. |
| `evalSuite.public.swebenchVerified.cron` | five-field cron | `0 4 1 * *` | Read and kept; not scheduled yet. |
| `evalSuite.public.swebenchVerified.budgetUsd` | number > 0 | `60` | Read and kept; not scheduled yet. |
| `evalSuite.public.swebenchVerified.registry` | string | blank | Read and kept; not scheduled yet. |
| `evalSuite.public.swebenchVerified.graderWorkers` | integer ≥ 1 | `4` | Read and kept; not scheduled yet. |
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
- Each alert is also written to observability as an `eval.regression` event.
- Both runs spend real model money, up to their budget caps.
- These keys are operator settings in `config.yaml`. They are not fields of `PersonalityConfig`.

## See also {#see-also}

- [config.yaml reference](../config-yaml.md): the index of every section and its page.
