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
| `SpecIssue` | type | `{ path, message }`. |
| `MAX_CHECKS`, `MAX_RUBRIC`, `MAX_TIMEOUT_SEC`, `DEFAULT_TIMEOUT_SEC` | consts | Spec limits. |

## Seam

Contract types come from `@ethosagent/types` (`packages/types/src/goal-verifier.ts`); this package defines none of them. Archcheck layer: `extensions`. Depends only on `@ethosagent/types`.

Rules are pinned by `src/__tests__/spec.test.ts`. Limitations: the SQL gate is a conservative, dialect-free text check, not a parser. It refuses any `;` except one trailing, plus `/*` block comments (PostgreSQL nests them), backslashes, `#`, backticks and dollar quotes (`$$`, `$tag1$`) anywhere (so a legitimate literal containing those is refused too); it only strips leading `--` comments before requiring SELECT/WITH. It does not stop a data-modifying CTE such as `WITH x AS (DELETE ... RETURNING *) SELECT ...`; only read-only execution (read-only transaction or `-readonly` driver flags, D5) guards that. Env names must match `^[A-Za-z_][A-Za-z0-9_]{0,63}$` and may not be `LD_*`, `DYLD_*`, `BASH_ENV`, `ENV`, `PATH`, `HOME` or `SHELL`; header names must be RFC 7230 tokens.
