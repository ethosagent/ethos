# @ethosagent/goal-verifier

## Purpose

Verifier-first goals: validates an untrusted check spec (`VerifierSpec`) before a goal's checks are locked, and classifies each executable check as strong or weak. Later tasks add locking, sandboxed execution, matchers and judging to this package.

## Public surface

Exported from `src/index.ts` (single `.` entry in `package.json` `exports`).

| Export | Kind | One line |
|---|---|---|
| `validateCheckSpec` | function | Narrows an `unknown` to a normalised `VerifierSpec`, or returns `SpecIssue[]` with JSON-path-like paths. |
| `normalizeSpec` | function | Fills defaults (timeout, baseline, threshold, network, workspace, expectExit, minPassed) on an already-valid spec. |
| `checkStrength` | function | `'strong'` or `'weak'` for one `ExecutableCheck`. |
| `EvidenceStore` | class | Redacts (exact secret values, patterns, PII), caps and stores evidence bytes in the injected CAS, appends the row; `read` re-hashes and refuses redacted/purged; `prune` deletes unreferenced blobs only. Caps: `EVIDENCE_BLOB_CAP` 1 MiB, `EVIDENCE_GOAL_CAP` 32 MiB. |
| `SpecIssue` | type | `{ path, message }`. |
| `MAX_CHECKS`, `MAX_RUBRIC`, `MAX_TIMEOUT_SEC`, `DEFAULT_TIMEOUT_SEC` | consts | Spec limits. |

## Seam

Contract types come from `@ethosagent/types` (`packages/types/src/goal-verifier.ts`); this package defines none of them. Archcheck layer: `extensions`. Depends on `@ethosagent/types` and `@ethosagent/safety-redact`.

`EvidenceStore` limitations: only the literal secret value is scrubbed (not URL/base64 forms or a decoded DSN with `@` in the password); pattern redaction is regex-limited (glued or adjacent keys are neither redacted nor detected) and `detectSecrets` uses the same regexes; `prune` needs `allGoalIds` (every goal with evidence) and is excluded from in-flight `put`s only in-process (across processes D4 must hold one lock global to the evidence root, not per goal, around `prune` and every `put`); a `cas.remove` failure is thrown after rows are marked purged, leaving orphan bytes; base64 evidence is refused until plan item #8; D3 must append a `baseline` evidence row for every locked file.

Rules are pinned by `src/__tests__/spec.test.ts`. Limitations: the SQL gate is a conservative, dialect-free text check, not a parser. It refuses, anywhere in the text: any comment (`--`, `/*`), `\r`, any `;` except one trailing, backslash, `#`, backtick and dollar quotes (`$$`, `$tag1$`), so a legitimate literal containing those is refused too; the query must then start with SELECT or WITH (case-insensitive). It does not stop a data-modifying CTE such as `WITH x AS (DELETE ... RETURNING *) SELECT ...`; only read-only execution (read-only transaction or `-readonly` driver flags, D5) guards that. Env names must match `^[A-Za-z_][A-Za-z0-9_]{0,63}$` and may not be `LD_*`, `DYLD_*`, `BASH_ENV`, `ENV`, `PATH`, `HOME` or `SHELL`; header names must be RFC 7230 tokens.
