---
title: "CLI: ethos harness"
description: "Subcommands that search for a better user personality: init, climb, run, status, tree, show, diff, send, restore, metrics and gc, with flags and exits."
kind: reference
audience: user
updated: 2026-12-01
---

## Synopsis {#synopsis}

Commands for harness evolution: a search over a user [personality](../../../getting-started/glossary.md#personality)'s own `SOUL.md` Expression, toolset and context settings, scored against your eval tasks. Opt-in: every command refuses unless `evolution.enabled` is `true` and the personality is listed in `evolution.personalities` (`evolutionGate`, `packages/wiring/src/harness.ts`). Part of the [CLI reference](../cli.md). Task walkthrough: [Evolve a personality](../../how-to/evolve-a-personality.md).

Synopsis: `ethos harness <command> [args] [--json]`

## ethos harness {#ethos-harness}

| Command | What it does |
|---|---|
| `init <personality>` | Records the live personality as the archive root. Idempotent. Writes nothing to the personality. |
| `climb <personality> --tasks <f> --expected <f> [--generations N] [--budget USD]` | Greedy hill-climb: one parent, keep the best child. |
| `run <personality> --tasks <f> --expected <f> [--generations N] [--budget USD] [--seed S]` | Open-ended search: weighted parent choice, smoke stage, admission, held-out at the end. Never submits. |
| `status <personality>` | Counts by status, the live variant and the best score. |
| `tree <personality>` | The lineage, one line per variant, live marked. |
| `show <variant>` | One variant: op, lineage, files, score. |
| `diff <variant> [<other>]` | Changed files and a unified diff. Default: against the parent. |
| `send <variant> [--tasks <f> --expected <f>]` | Submits a held-out winner to the learning inbox as a `variant` candidate. |
| `restore <personality> <variant>` | Submits a root or admitted ancestor as a restore candidate. |
| `metrics <personality>` | Best held-out series, cost per generation, rollback and admission rates, held-out quota. |
| `gc [--apply]` | Removes variant blobs no archived variant names. Dry run unless `--apply`. |

A `<variant>` is an id or any prefix of at least 6 characters. `--json` prints one JSON document with `ok: true` plus the command's fields.

## Behaviour {#behaviour}

| Command | Guarantee | Enforcer |
|---|---|---|
| all | Built-in personalities are refused. | `evolutionGate` with `personalityKind` |
| `run`, `climb` | One run per personality; a second names the holder's pid. | `acquireEvolutionLock`, `packages/wiring/src/evolution.ts` |
| `run`, `climb` | Variants are scored in isolation; no live file is written. | `OverlayStorage`; `extensions/harness-evolution/src/__tests__/no-live-writes.test.ts` |
| `run`, `climb` | With `evolution.evalMode: sandbox`, the run refuses at start unless the personality's exec route is a sandbox with a strict attestation; then only the built-in `terminal`, `run_code`, `run_tests` and `lint` run, and every other registry-dispatched tool is a stub. | `applySandboxEval` (`packages/wiring/src/variant-sandbox.ts`), preflight in `search` (`packages/wiring/src/harness.ts`); `packages/wiring/src/__tests__/variant-sandbox-mode.test.ts` |
| `send` | Refused without a recorded held-out win under today's model and suite. | `submitContender`, `extensions/harness-evolution/src/promotion.ts` |
| `send`, `restore` | Only submit. Approval is `ethos learning approve <id> --override "<reason>"`, by a human. | `autoPromotionDecision`, `extensions/learning-inbox/src/auto-promotion.ts` |
| `gc` | Removes only unreferenced blobs older than 10 minutes; `--apply` refuses while any evolution run lock is held. | `collectBlobs` (`packages/wiring/src/harness-gc.ts`), `Harness.gc` (`packages/wiring/src/harness.ts`); `packages/wiring/src/__tests__/harness-gc.test.ts` |
| `gc` | Requires `evolution.enabled`; a dry run on a fresh install creates the archive. | `assertEnabled`, `packages/wiring/src/harness.ts` |
| `init`, `climb`, `run`, `gc` | CLI only. The web Lineage tab shows results and offers send and restore (UI-parity exception pending owner confirmation). | `apps/web-api/src/rpc/evolution.ts` exposes no start or gc procedure |

## Exit codes {#exit-codes}

| Code | Meaning |
|---|---|
| `0` | Success, including a search that found no winner. |
| `1` | A refusal or error, or a search that stopped on an engine error. |
| `130` | A search interrupted with Ctrl+C. |

## Examples {#examples}

```bash
ethos harness gc --json
```

```json
{"ok":true,"applied":false,"present":15,"kept":12,"removed":["<sha256>"],"skippedRecent":0}
```

## Source {#source}

[`apps/ethos/src/commands/harness.ts`](https://github.com/ethosagent/ethos/blob/main/apps/ethos/src/commands/harness.ts) parses and prints; [`packages/wiring/src/harness.ts`](https://github.com/ethosagent/ethos/blob/main/packages/wiring/src/harness.ts) composes. Tests: `apps/ethos/src/commands/__tests__/harness*.test.ts`.

## See also {#see-also}

- [Evolve a personality](../../how-to/evolve-a-personality.md)
- [evolution.* config reference](../config-yaml/learning.md#evolution)
- [CLI: batch, eval, evolve, learning and plugin commands](evolve-and-learn.md)
