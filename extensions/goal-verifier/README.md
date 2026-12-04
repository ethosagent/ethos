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

Rules are pinned by `src/__tests__/spec.test.ts`. Limitation: the SQL single-statement check is a conservative scanner (quotes and comments aware), not a SQL parser; a `;` inside a string literal is fine, but dollar-quoted bodies are not understood and a stray `;` there is refused.
