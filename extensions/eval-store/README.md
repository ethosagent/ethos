# @ethosagent/eval-store

STRICT SQLite store (`~/.ethos/evals/evals.db`) for eval suite run history, attempts, task status and regression alerts.

`SQLiteEvalStore` is the single owner. `synchronous = FULL`. SuiteRunner writes runs and attempts; `analyzeRun` (eval-harness `src/analyze.ts`) is the only caller of `upsertTaskStatus` and `insertAlert`, so it alone writes `eval_task_status` and `eval_alerts` (pinned by `src/__tests__/single-owner.test.ts`). Readers: `taskStatus`, `alerts(runId)`, `latestAlert(suiteId)`, and `recentRuns(suiteId, { status: 'valid', trigger?, limit })`, which judges validity per suite (R11).
