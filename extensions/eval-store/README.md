# @ethosagent/eval-store

STRICT SQLite store (`~/.ethos/evals/evals.db`) for eval suite run history, attempts, task status and regression alerts.

Eval scores outlive observability retention, so trend history lives here and not in the observability store.

- **Main exports.** `SQLiteEvalStore`, `evalsDbPath`, `EvalScoreReader`, the row types (`EvalRunRow`, `EvalAttemptRow`, `TaskStatusRow`, `AlertRow`, `TrendPoint`).
- **Layer.** `extensions`; imports `types` and `sqlite` only. eval-harness never imports it; `packages/wiring` binds it to eval-harness's `AnalysisStore` port.
- **Docs.** [How eval scores are computed](../../docs/content/using/explanation/how-eval-scores-are-computed.md), [Evaluate a personality](../../docs/content/using/how-to/evaluate-a-personality.md).

`SQLiteEvalStore` is the single owner. `synchronous = FULL`. SuiteRunner writes runs and attempts; `analyzeRun` (eval-harness `src/analyze.ts`) is the only caller of `upsertTaskStatus` and `insertAlert`, so it alone writes `eval_task_status` and `eval_alerts` (pinned by `src/__tests__/single-owner.test.ts`). Readers: `taskStatus`, `alerts(runId)`, `latestAlert(suiteId)`, and `recentRuns(suiteId, { status: 'valid', trigger?, limit })`, which judges validity per suite (R11).
