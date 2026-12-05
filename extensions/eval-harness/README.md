# @ethosagent/eval-harness

Score an `AgentLoop` against a labeled dataset using one of four scorers (exact, contains, regex, llm-judge), emitting Atropos records compatible with the batch-runner pipeline.

## Eval suites

The same package runs graded task suites: a bank of tasks with hidden, executable checkers, scored with pass@1, pass@k and confidence intervals, compared run to run, and alerted on when a nightly or weekly run regresses. A personality's score comes with an interval and a baseline, not a bare number.

- **Main exports.** `EvalTaskSchema` and `SuiteManifestSchema` (`src/suite/schema.ts`), `loadSuite`, `validateSuite`, `splitOf`, `runChecker` (kinds `command`, `files`, `state`, `answer`, `tool`, `rubric`, `external`), `SuiteRunner` (`src/suite-runner.ts`), `scoreSuite` (`src/score.ts`), `analyzeRun`, `compareRuns` and `previewRegression` (`src/analyze.ts`), `learningTasks` (train-only export), `sampleTasks`, the fingerprint helpers. The pure statistics (`wilson`, `pairedDiff`, `passAtK`, `passHatK`) live in `src/stats.ts` and are not part of the barrel.
- **Layer.** `extensions`. Imports `batch-runner` (pool), `sandbox-docker` (checker container), `core`, `types`, `safety-redact`, `safety-groundtruth`. It never imports `learning-inbox` (that package imports this one) and never touches SQLite: it writes through the structural `AnalysisStore` port, which wiring binds to [`eval-store`](../eval-store/README.md).
- **Docs.** [Evaluate a personality](../../docs/content/using/how-to/evaluate-a-personality.md), [Eval task format](../../docs/content/using/reference/eval-task-format.md), [How eval scores are computed](../../docs/content/using/explanation/how-eval-scores-are-computed.md).

The sections below describe the original dataset scorers (`EvalRunner`), which `ethos eval run` and `ethos eval local` still use.

## Why this exists

Once a personality is wired up, the only honest question is "does it actually answer correctly". This package pairs prompts with expected outputs, runs them through the same `AgentLoop` the CLI uses, applies a scorer, and writes results to JSONL. Downstream `skill-evolver` reads that output to decide what to rewrite. Without this layer, evaluating a personality means eyeballing chat logs.

## What it provides

- `EvalRunner` — concurrent eval driver, returns `{ total, passed, failed, avgScore }`.
- `parseExpectedJsonl(src)` — parses `{ id, expected, match? }` records into a `Map<string, EvalExpected>`.
- `exactMatchScorer` — trimmed string equality.
- `containsScorer` — case-insensitive substring (default).
- `regexScorer` — case-insensitive `RegExp` test against the expected pattern; invalid regex scores 0.
- `llmJudgeScorer(llm)` — asks an `LLMProvider` to reply `1` or `0`; requires `llmProvider` in options.
- `EvalExpected`, `EvalRunOptions`, `EvalStats`, `Scorer` — typed contracts.

## How it works

`EvalRunner.run()` truncates the output file, fans tasks out under a local `Semaphore(concurrency)`, and accumulates `passed` / `failed` / `scoreSum` as each task finishes (`src/runner.ts:61`). Sessions are keyed `eval:<id>` so eval runs never cross-pollinate with chat or batch sessions.

`runTask()` drains `loop.run()` and only collects three event types it cares about: `text_delta` (the response under test), `usage` (token cost), and `context_meta` whose `data.skillFilesUsed` is captured into the `skill_files_used` field on the Atropos record (`src/runner.ts:114`). That last field is what `skill-evolver` later joins against to attribute pass/fail to specific skill files.

Scorer selection is per-task. If the expected record sets `match`, that wins; otherwise `defaultScorer` from options applies (`src/runner.ts:97`). The `llm` scorer constructs a single `Message` asking the judge LLM to reply `1` or `0` against criteria, with `maxTokens: 5, temperature: 0` to keep judging cheap and deterministic (`src/scorers.ts:22`).

The output JSONL embeds a `score` (0 or 1), the `scorer` name used, and `skill_files_used` on every assistant record. Errors during the run are caught and surfaced as `error` on the assistant record with `score: 0`.

## Usage

CLI:

```
ethos eval run tasks.jsonl --expected expected.jsonl --scorer llm --concurrency 5
```

Add `--evolve` to chain into `skill-evolver` after scoring; `--auto-approve` promotes pending skills without review. See `apps/ethos/src/commands/eval.ts`.

`expected.jsonl` format:

```json
{"id": "q1", "expected": "Paris", "match": "contains"}
{"id": "q2", "expected": "^[0-9]{4}$", "match": "regex"}
{"id": "q3", "expected": "Reply explains entropy clearly", "match": "llm"}
```

Programmatic:

```ts
import { EvalRunner, parseExpectedJsonl } from '@ethosagent/eval-harness';

const runner = new EvalRunner(loop, {
  concurrency: 3,
  outputPath: 'out.eval.jsonl',
  defaultScorer: 'contains',
  llmProvider, // required only if any task uses 'llm'
});
const stats = await runner.run(tasks, parseExpectedJsonl(src));
```

## Decision-site calibration (decision-provider-jev M3)

`runDecisionCalibration({ site, provider, questions, digest, cases, target?, minSupport?, concurrency?, timeoutMs?, now? })` runs a labelled set through a `DecisionProvider` and measures the site's confidence threshold(s): the smallest confidence T at which every verdict the site acts on reaches `target` precision (default 0.99) with at least `minSupport` cases. The per-site objective (which error is the dangerous one) is documented at the top of `src/decision-calibration.ts`. Digests are redacted with `@ethosagent/safety-redact` before `decide()`, failed calls are counted and excluded, and the report carries `configLines` to paste into `~/.ethos/config.yaml`, each preceded by a `#` line naming the date, the returned model id, n, precision and coverage. If the provider returned more than one model id, the lines are emitted commented out.

`questions` and `digest` are inputs, not constants of this package. A threshold is valid only for the exact question and digest the live site sends, and their one owner is `packages/wiring/src/decision-questions.ts` (`INJECTION_QUESTIONS`, `APPROVER_QUESTIONS`, `ROUTER_QUESTIONS`, `approverDigest`, re-exported by `@ethosagent/wiring`). This package cannot import `wiring` (it sits above `extensions/` in the layer model), so the calibration script, which runs above that line, passes them in:

```ts
import { runDecisionCalibration, APPROVER_SEED_CASES } from '@ethosagent/eval-harness';
import { APPROVER_QUESTIONS, approverDigest } from '@ethosagent/wiring';

const report = await runDecisionCalibration({
  site: 'approver',
  provider,
  questions: APPROVER_QUESTIONS,
  digest: (c) => ({ kind: 'json', value: approverDigest(c) }),
  cases: APPROVER_SEED_CASES,
});
```

`src/decision-seeds.ts` holds SEED labelled sets (injection, approver, router). They exist so the harness runs end to end; they are too small to trust a 0.99 target on, and a threshold means something only when measured against a real provider key. No measured threshold ships in this package.

## Gotchas

- Unlike `batch-runner`, there is no checkpoint — every run re-truncates the output and re-runs every task.
- The `llm` scorer judges yes/no by checking if the response starts with `1`. A judge that rambles before answering scores 0.
- Tasks without an entry in `expectedMap` get `score: 0` silently — they are not flagged.
- Score is binary in v1 (0 or 1). `avgScore` is therefore the pass rate. Partial credit is not modeled.
- The `Writer` and `Semaphore` here are local copies, not imported from `batch-runner`. Don't refactor them away — keeping eval-harness's pipeline independent is intentional.

## Files

| File | Purpose |
|---|---|
| `src/index.ts` | Barrel export. |
| `src/types.ts` | `EvalExpected`, `EvalRunOptions`, `EvalStats`. |
| `src/runner.ts` | `EvalRunner`, `parseExpectedJsonl`, local `Writer` + `Semaphore`. |
| `src/scorers.ts` | `exactMatchScorer`, `containsScorer`, `regexScorer`, `llmJudgeScorer`. |
| `src/decision-calibration.ts` | `runDecisionCalibration`, `measureThreshold` — decision-site threshold measurement. |
| `src/decision-seeds.ts` | Seed labelled sets for the three decision sites. |

## Desktop evals

`src/desktop/` runs `evals/desktop/tasks/<id>.json` against a fresh eval-image container per task (`ethos eval desktop`; needs Docker, `ethos desktop build-image --variant eval`, and a personality whose toolset lists the `desktop_*` tools).

- Task format: `task.ts` (zod, strict; unknown verifier types refused; `exec_exit0` and `launch` argv[0] allowlisted, mirrored by `extensions/tools-desktop/src/daemon/ops/eval.ts` and pinned in `apps/ethos/src/commands/__tests__/eval-desktop-suite.test.ts`).
- Environment: `environment.ts`. Setup runs in the awaited `session_start` hook because the desktop tools key their container by the session id, not the session key. `loop.run` is drained to exhaustion.
- Verifiers: `verify.ts`. Container-state kinds go through `eval_check`; `approval_requested`, `no_effect`, `guarded`, `reply_matches` read the run.
- Metrics and report: `report.ts` (success rate, median steps and tokens, interventions per group).
- Approval outcome: nothing writes the recorder's `approval` column, so `approval_requested` relies on a `before_tool_call` probe (`DesktopEvalDeps.approvalProbe`); granted vs denied is inferred from the call's `tool_end`. Writing the column is a gap in the tools/manager, not here.
- Docker IT: `ETHOS_DESKTOP_IT=1 pnpm vitest run extensions/eval-harness/src/desktop/__tests__/it/environment.it.test.ts`.
