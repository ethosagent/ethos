# @ethosagent/harness-evolution

## Purpose

Archive and search engine for personality variants. A variant is a content-addressed manifest over the mutable surface of a [personality](../../docs/content/getting-started/glossary.md#personality): the Expression region of `SOUL.md`, `toolset.yaml`, three `context_layering` keys of `config.yaml`, and personality-scoped skills. The engine proposes, scores and archives variants. It never changes a live personality: a human approves a held-out winner through the learning inbox. How to run it: [Evolve a personality](../../docs/content/using/how-to/evolve-a-personality.md).

## Public surface

Exported from `src/index.ts`. The composition (lock, loops, inbox) is `packages/wiring/src/harness.ts`; the CLI is `ethos harness` (`apps/ethos/src/commands/harness.ts`).

| Export | One line |
|---|---|
| `variantIdOf`, `manifestDiff`, `applyOp` | `variantId = sha256(canonicalJson(manifest))`; pure op applier over file contents. |
| `checkVariantSurface`, `assertVariantPath`, `descriptorOf` | Path allowlist, per-class change rules, MAP-Elites buckets. |
| `SQLiteEvolutionArchive`, `VariantBlobs` | The archive (`learning/evolution/archive.db`) and the blob owner. |
| `runClimb`, `runEvolution` | The v0 greedy climb and the open-ended search. |
| `wins`, `heldoutAllowance` | The held-out gate and its per-suite quota. |
| `submitContender`, `submitRestore`, `reconcilePromotions` | The only paths to the inbox, and the archive's view of what it decided. |
| `computeMetrics`, `planBlobGc` | Metrics and the garbage-collection plan. |

## Guarantees and their enforcers

Each row names the code that enforces it and the test that pins it. `src/__tests__/structure.test.ts` fails if a row's file, symbol or test is missing.

| Guarantee | Enforcer | Symbol | Test |
|---|---|---|---|
| Only allowlisted paths and changes | `extensions/harness-evolution/src/surface.ts` | `checkVariantSurface` | `extensions/harness-evolution/src/__tests__/surface.test.ts` |
| A child loads as a valid personality | `packages/wiring/src/evolution.ts` | `createVariantChecks` | `packages/wiring/src/__tests__/variant-checks.test.ts` |
| Evaluation never writes | `extensions/learning-inbox/src/overlay-storage.ts` | `OverlayStorage` | `extensions/learning-inbox/src/__tests__/overlay-storage.test.ts` |
| Evaluation runs in isolation | `packages/wiring/src/evolution.ts` | `createVariantLoop` | `packages/wiring/src/__tests__/variant-isolation.test.ts` |
| Sandbox mode runs only the exec-routed built-ins, only in a strictly attested sandbox | `packages/wiring/src/variant-sandbox.ts` | `applySandboxEval` | `packages/wiring/src/__tests__/variant-sandbox-mode.test.ts` |
| The engine never writes live personality files | `extensions/harness-evolution/src/blobs.ts` | `VariantBlobs` | `extensions/harness-evolution/src/__tests__/no-live-writes.test.ts` |
| Live changes only through the inbox | `extensions/learning-inbox/src/promote-variant.ts` | `promoteVariant` | `extensions/learning-inbox/src/__tests__/promote-variant.test.ts` |
| A variant is never auto-promoted | `extensions/learning-inbox/src/auto-promotion.ts` | `autoPromotionDecision` | `extensions/learning-inbox/src/__tests__/auto-promotion-variant.test.ts` |
| Held-out gate | `extensions/harness-evolution/src/heldout.ts` | `wins` | `extensions/harness-evolution/src/__tests__/heldout.test.ts` |
| Held-out text never reaches the mutator | `extensions/harness-evolution/src/mutator-input.ts` | `buildMutatorInput` | `extensions/harness-evolution/src/__tests__/mutator-input.test.ts` |
| Held-out text reaches no archive, view or candidate | `extensions/harness-evolution/src/store.ts` | `recordEvaluation` | `packages/wiring/src/__tests__/heldout-canary.test.ts` |
| One run per personality | `packages/wiring/src/evolution.ts` | `acquireEvolutionLock` | `packages/wiring/src/__tests__/harness-lock.test.ts` |
| Archive single writer | `extensions/harness-evolution/src/store.ts` | `SQLiteEvolutionArchive` | `extensions/harness-evolution/src/__tests__/store.test.ts` |
| Eval sessions never become cases | `extensions/learning-inbox/src/cases.ts` | `LEARNING_EXCLUDED_KEY_PREFIXES` | `extensions/learning-inbox/src/__tests__/cases.test.ts` |
| No new `AgentLoop.run` site | `packages/core/src/agent-loop.ts` | `AgentLoop` | `packages/core/src/__tests__/audience-census.test.ts` |
| Every candidate-kind switch handles `variant` | `extensions/learning-inbox/src/store.ts` | `CandidateKind` | `extensions/learning-inbox/src/__tests__/kind-switches.test.ts` |
| `gc` removes only unreferenced blobs | `packages/wiring/src/harness-gc.ts` | `collectBlobs` | `packages/wiring/src/__tests__/harness-gc.test.ts` |
| The whole loop round-trips | `packages/wiring/src/harness.ts` | `createHarness` | `packages/wiring/src/__tests__/evolution-e2e.test.ts` |

## Limitations

- Dry-run evaluation (the default): tools are not executed, so a toolset removal can look better than it is. `evalMode: sandbox` runs the built-in `terminal`, `run_code`, `run_tests` and `lint` for real, only on a sandbox whose attestation is strict; every other registry-dispatched tool stays a stub (the turn-end memory flush is not one). `SandboxExecutionBackend.attest()` is partial, so only a backend that itself attests strict passes today. Sandbox compute is not counted in the run budget.
- No verifier yet: held-out wins need `evolution.heldout.minVerifiedShare: 0` and are reported "unverified".
- `dedupeRate` is null: dedupe hits are not stored (`src/metrics.ts`).
- A variant promote writes files one at a time, not atomically across files (`promoteVariant` retries converge per file; rollback refuses a live edit).
- `gc` never deletes variant rows, so a rejected variant's blobs stay while its row exists.

## Seam

Archcheck layer: `extensions`. Imports `@ethosagent/types`, `@ethosagent/sqlite` and `@ethosagent/personalities` only; no `node:fs` (`__tests__/no-live-writes.test.ts`). Text scanners arrive as injected `textChecks`.
