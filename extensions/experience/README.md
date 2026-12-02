# @ethosagent/experience

## Purpose

The experience flywheel's state and contracts. Real sessions and goal verdicts become labelled evidence (outcome labels, thumbs feedback), and lessons shown to the model get helpful/harmful counters. Everything lives in one STRICT SQLite file, `learning/experience.db`. Later tasks add the labeller, miner, reflector, curator and playbook injector to this package.

## Public surface

Exported from `src/index.ts` (single `.` entry in `package.json` `exports`).

| Export | Kind | One line |
|---|---|---|
| `SQLiteExperienceStore` | class | The single writer of `experience.db`: feedback, label replacement, session outcomes, exposures, counters, retire flag, corrections. |
| `EXPERIENCE_DB_RELATIVE`, `experienceDbPath` | const, function | The database location under the data dir. |
| `labelId` | function | `sha256(source\|sessionId\|messageId\|observedAt)` truncated to 16 hex chars. |
| `OutcomeSignal`, `OutcomeLabel`, `TurnOutcome`, `SessionOutcomeRow`, `FeedbackInput`, `LessonExposure`, `CounterUpdate`, `LessonStats`, `CorrectionRecord` | types | The contracts later tasks build on. |

## Seam

Archcheck layer: `extensions`. Consumes `Database` from `@ethosagent/sqlite` only. Listed in `.claude/rules/sqlite-durability.md` (`synchronous = NORMAL`: labels are recomputed from `sessions.db` every night, and a lost exposure under-counts by one). The file is carried by backups as `state` through the `WAL_STORES` row in `packages/wiring/src/backup/scopes.ts`.

Pinned by `src/__tests__/store.test.ts`: every table is STRICT, the durability posture is NORMAL on a WAL file, `replaceSessionLabels` is one transaction that keeps `reflected_at`, `latestFeedback` lets a `cleared` event drop the message and breaks ties on `rowid`, and `applyCounts` applies each exposure once (R3).

## Testing

```
pnpm vitest run extensions/experience
```
