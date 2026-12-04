---
title: "Evolve a personality"
description: "Search for a better SOUL.md expression, toolset or context setting against your own eval tasks, then approve a held-out winner by hand or roll it back."
kind: how-to
audience: user
slug: evolve-a-personality
time: "30 min"
updated: 2026-12-01
---

## Task

Search for a better version of one of your own [personalities](../../getting-started/glossary.md#personality) (a directory of files that decides the agent's voice, tools and model) by scoring variants against tasks you wrote, then promote a winner you have reviewed.

## Result

A lineage of scored variants in `~/.ethos/learning/evolution/archive.db`, and at most one reviewed change in your live personality files. Nothing goes live from a search. Every change to `SOUL.md`, `toolset.yaml` or `config.yaml` passes through the learning inbox and your approval, and you can undo it.

## Prereqs

- A user personality. Built-in personalities are refused: duplicate one first with `ethos personality duplicate <builtin> <new-id>` (`evolutionGate` in `packages/wiring/src/harness.ts`).
- 50 or more eval tasks in the `ethos eval` format below. About 30% of task ids land in the held-out split (`DEFAULT_HELDOUT_FRACTION`, `extensions/harness-evolution/src/jsonl-split-source.ts`), and a win needs at least 10 held-out tasks (`MIN_HELDOUT_N` in `extensions/harness-evolution/src/heldout.ts`).
- A provider key: the mutator is an LLM call, and a search spends real money. Two caps stop it: `evolution.maxCostUsdPerGeneration` and `evolution.maxCostUsdPerRun`.

## Steps

### 1. Opt in

Add to `~/.ethos/config.yaml`:

```yaml
evolution.enabled: true
evolution.personalities: coder
evolution.heldout.minVerifiedShare: 0
```

`minVerifiedShare: 0` is the v0 setting. No verifier exists yet, so at the default `0.7` no variant can win. At `0` a win is allowed and every report calls it `unverified held-out` (`wins` in `extensions/harness-evolution/src/heldout.ts`). The keys are listed in the [evolution.* reference](../reference/config-yaml/learning.md#evolution) and in **Settings → Automation → Evolution** on the web.

### 2. Write the eval files

Two JSONL files, one record per line, the same files `ethos eval run` reads (`parseExpected` and `JsonlSplitSource` in `extensions/harness-evolution/src/jsonl-split-source.ts`).

`tasks.jsonl`:

```json
{"id": "t1", "prompt": "Rename the function parse to parseConfig in src/config.ts"}
```

`expected.jsonl`:

```json
{"id": "t1", "expected": "parseConfig", "match": "contains"}
```

`match` is `exact`, `contains`, `regex` or `llm`, and is optional. Whether a task is held out is decided by its id alone, so adding tasks never moves an existing one.

### 3. Record the starting point

```bash
ethos harness init coder
```

```text
recorded root 3f9a1c2b7d (epoch 0) for coder
```

The live personality becomes the archive root. Nothing is written to it.

### 4. Search

```bash
ethos harness run coder --tasks tasks.jsonl --expected expected.jsonl --generations 3 --budget 5
```

```text
harness run  coder  epoch 0  seed 1  40 train tasks  root 3f9a1c2b7d alpha 0.425
gen  parent      child       outcome   alpha  note
1    3f9a1c2b7d  b81e02a4c9  admitted  0.575
...
best b81e02a4c9 alpha 0.575  stop: generations  cost $1.9120 (mutator $0.2210)
held-out:
  b81e02a4c9 WIN 0.610 vs live 0.480 (unverified held-out)
Nothing was written or submitted. Send a winner with `ethos harness send <variant> --tasks ... --expected ...`.
```

Use `ethos harness climb` for the simpler greedy search (one parent, keep the best); `run` picks parents across the whole archive, prunes weak children early and keeps different-but-not-worse variants. Only one run per personality can hold the lock (`acquireEvolutionLock`, `packages/wiring/src/evolution.ts`); a second run names the holder's pid.

A child can only change the Expression region of `SOUL.md`, remove tools from `toolset.yaml` (never add), set three `context_layering` keys, or edit personality skills. Anything else is refused (`checkVariantSurface`, `extensions/harness-evolution/src/surface.ts`).

### 5. Look around

```bash
ethos harness status coder
ethos harness tree coder
ethos harness show b81e02a4
ethos harness diff b81e02a4
ethos harness metrics coder
```

`tree` prints the lineage with the live variant marked. `diff` defaults to the variant's parent and prints a unified diff. `metrics` shows the best held-out score over time, cost per generation, the admission rate, the rollback rate and the held-out quota used. The **Lineage** tab of a personality on the web shows the same tree.

### 6. Send a winner to the inbox

```bash
ethos harness send b81e02a4
```

```text
submitted variant b81e02a4c9 as candidate c-mf3k2x9 (toolset.yaml)
Nothing was written to the live personality. A human approves it in the inbox:
  ethos learning approve c-mf3k2x9 --override "held-out win recorded by ethos harness"
```

`send` refuses a variant with no recorded held-out win (`submitContender`, `extensions/harness-evolution/src/promotion.ts`). It reuses the suite of the run that recorded the win, or take `--tasks` and `--expected`. A win measured under another model or suite version is refused.

### 7. Approve it yourself

```bash
ethos learning approve c-mf3k2x9 --override "held-out win recorded by ethos harness"
```

A variant is never auto-promoted, whatever `autoApprove` or `skill_evolution.promotion` say (`autoPromotionDecision`, `extensions/learning-inbox/src/auto-promotion.ts`). The override reason is required because a variant has no replay verdict (`LearningInbox.approve`, `extensions/learning-inbox/src/inbox.ts`). Approval writes the files one by one: `toolset.yaml` and `config.yaml` through the personality registry, the Expression through the Living Soul history (`promoteVariant`, `extensions/learning-inbox/src/promote-variant.ts`). Review the diff in the web **Learning** inbox first if you prefer.

### 8. Roll back, or restore an ancestor

```bash
ethos learning rollback c-mf3k2x9
ethos harness restore coder 3f9a1c2b7d
```

`rollback` restores the previous live bytes. It refuses when you edited a file after the promotion, so your edit is never overwritten (`rollbackVariant`, same file). `restore` submits any root or admitted ancestor as a candidate and prints its own approve command. A restored variant is checked against today's surface rules first.

### 9. Clean up

```bash
ethos harness gc
ethos harness gc --apply
```

```text
would remove 3 unreferenced blobs; kept 12 of 15
Run `ethos harness gc --apply` to delete them.
```

`gc` is a dry run unless `--apply`. It removes only blobs no archived variant names, skips blobs written in the last 10 minutes, and refuses `--apply` while any evolution run lock is held (`Harness.gc`, `packages/wiring/src/harness.ts`; pinned by `packages/wiring/src/__tests__/harness-gc.test.ts`). `gc` requires `evolution.enabled` (`assertEnabled`, same file), and a dry run on a fresh install creates the archive, because the reference set comes from it (`packages/wiring/src/harness-gc.ts` header). Add `--json` to any `ethos harness` command for scripts.

## Verify

Before approving, check the live files are untouched, and after approving, that they match the variant:

```bash
ethos harness diff b81e02a4
cat ~/.ethos/personalities/coder/toolset.yaml
```

`packages/wiring/src/__tests__/evolution-e2e.test.ts` runs this whole loop and asserts live bytes after every step.

## Troubleshoot

**`Harness evolution is off (evolution.enabled is false).`** — Step 1. This is also the kill switch: setting it to `false` stops new runs and web writes. Promoted variants stay live; undo each with `ethos learning rollback <candidate-id>`.

**`Personality "x" is not listed in evolution.personalities.`** — Add the id to the list.

**`mean delta 0.01 < 0.03`, or `unverified`.** — The contender did not beat live by `evolution.heldout.minDelta`, or `minVerifiedShare` is above `0` with no verifier. A win is not retried for free: each suite version allows `evolution.heldout.maxQueriesPerVersion` held-out looks (`heldoutAllowance`, same file as `wins`).

**`Another harness run (pid 4242) holds the evolution lock`.** — Wait for that run, or check the pid is alive.

**The send says the win is from another context.** — The model or the eval files changed since the run. Run again.

**`Sandbox evaluation refused for "x": ...`** — `evolution.evalMode` is `sandbox`, and the personality's commands do not run in a sandbox whose attestation is strict. The message names what is missing: no sandbox route (`execution.sandbox.for.<id>`), a partial attestation, or `execution.sandbox.workloads` without `evals`. Set `evolution.evalMode: dry` to run anyway. Scores from the two modes are never compared: the mode is part of the context hash (`contextPartsFor`, `packages/wiring/src/harness.ts`; `contextHash`, `extensions/harness-evolution/src/context-hash.ts`).

## Limits

- Evaluation is a dry run by default: tools are not executed, so removing a tool can look better than it is. `evolution.evalMode: sandbox` runs the built-in `terminal`, `run_code`, `run_tests` and `lint` for real, only in a sandbox whose attestation is strict; every other tool dispatched through the tool registry stays a stub (`applySandboxEval`, `packages/wiring/src/variant-sandbox.ts`). The built-in sandbox backend's attestation is partial today, so only a backend that itself attests strict (for example a plugin backend) can pass.
- Sandbox mode builds one evaluation loop at the start of `climb` and `run`, including its MCP servers, and refuses after that build, before any run is recorded or any model is called.
- The turn-end memory flush calls the memory tool directly rather than through the registry, so it is not stubbed. It writes into the read-only overlay, as in dry mode.
- Sandbox compute is not counted in a variant's eval cost or in `evolution.maxCostUsdPerRun`. It is recorded in the sandbox ledger.
- Running a search (`init`, `climb`, `run`) and `gc` are CLI only. The web Lineage tab shows results and offers send and restore. (Whether this stays a UI-parity exception is pending the owner's confirmation.)
- `dedupeRate` is not recorded, and the rollback rate counts the current state of each promotion (`extensions/harness-evolution/src/metrics.ts` header).
- Lesson and playbook conflicts are not shown in the inbox variant view.
- A multi-file promotion is per-file atomic, not atomic across files. A retry converges (`promote-variant.test.ts`, "R6").

## See also

- [evolution.* reference](../reference/config-yaml/learning.md#evolution)
- [CLI: ethos harness](../reference/cli/harness.md)
- [Why does a learned change need a replay before it goes live?](../explanation/learning-inbox.md)
- [Manage skill evolution](manage-skill-evolution.md)
