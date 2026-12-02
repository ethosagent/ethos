# @ethosagent/eval-store

STRICT SQLite store (`~/.ethos/evals/evals.db`) for eval suite run history, attempts, task status and regression alerts.

`SQLiteEvalStore` is the single owner. `synchronous = FULL`. SuiteRunner writes runs and attempts; `analyzeRun` writes task status and alerts.