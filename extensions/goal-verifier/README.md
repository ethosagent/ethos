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
| `DockerCheckSandbox`, `CheckSandbox`, `CheckRunPlan`, `CheckRunResult` | class, types | Runs one check per fresh `--rm` container (`/src` ro, `/locked` ro, `/work` and `/out` rw staging mounts, `--cap-drop ALL`, no docker socket) built from execution-docker's `buildDockerArgs`/`streamChild`/`withByteCeiling`; also `manifest`, `diff`, `readFiles` over the workspace in a throwaway container. |
| `compileSqlCheck` | function | Compiles a `sql` check to a read-only driver command; the query goes by argv, the DSN is `$ETHOS_CHECK_DSN`. |
| `runHttpCheck` | function | Runs an `http` check on the runner host through `safeFetch`; body capped at 1 MiB. |
| `SpecIssue` | type | `{ path, message }`. |
| `MAX_CHECKS`, `MAX_RUBRIC`, `MAX_TIMEOUT_SEC`, `DEFAULT_TIMEOUT_SEC` | consts | Spec limits. |

## Seam

Contract types come from `@ethosagent/types` (`packages/types/src/goal-verifier.ts`); this package defines none of them. Archcheck layer: `extensions`. Depends on `@ethosagent/types` and `@ethosagent/safety-redact`.

`EvidenceStore` limitations: only the literal secret value is scrubbed (not URL/base64 forms or a decoded DSN with `@` in the password); pattern redaction is regex-limited (glued or adjacent keys are neither redacted nor detected) and `detectSecrets` uses the same regexes; `prune` needs `allGoalIds` (every goal with evidence) and is excluded from in-flight `put`s only in-process (across processes D4 must hold one lock global to the evidence root, not per goal, around `prune` and every `put`); a `cas.remove` failure is thrown after rows are marked purged, leaving orphan bytes; base64 evidence is refused until plan item #8; D3 must append a `baseline` evidence row for every locked file.

Rules are pinned by `src/__tests__/spec.test.ts`. Limitations: the SQL gate is a conservative, dialect-free text check, not a parser. It refuses, anywhere in the text: any comment (`--`, `/*`), `\r`, any `;` except one trailing, backslash, `#`, backtick and dollar quotes (`$$`, `$tag1$`), so a legitimate literal containing those is refused too; the query must then start with SELECT or WITH (case-insensitive). It does not stop a data-modifying CTE such as `WITH x AS (DELETE ... RETURNING *) SELECT ...`; only read-only execution (read-only transaction or `-readonly` driver flags, D5) guards that. Env names must match `^[A-Za-z_][A-Za-z0-9_]{0,63}$` and may not be `LD_*`, `DYLD_*`, `BASH_ENV`, `ENV`, `PATH`, `HOME` or `SHELL`; header names must be RFC 7230 tokens.

## Check sandbox (`DockerCheckSandbox`)

Behaviour is pinned by `docker-args.test.ts` (pure) and `docker-sandbox.it.test.ts` (Docker-gated: needs a daemon plus `ETHOS_TEST_DOCKER_IMAGE`, a local digest-pinned image with bash and GNU coreutils/findutils/sed; `ETHOS_TEST_DOCKER_GIT_IMAGE` adds the git cases). No CI job runs it: run `ETHOS_TEST_DOCKER_IMAGE=debian@sha256:<digest> pnpm vitest run extensions/goal-verifier/src/__tests__/docker-sandbox.it.test.ts` locally.

- `/work` is a host staging directory mounted rw (under `stagingRoot`, written and removed through `Storage`), not the container layer: a non-root user cannot create `/work` there, and a tmpfs would cap the repo by RAM. `/out` and `/work` are not bounded by `--storage-opt`, so a check can fill host disk until its timeout.
- `diskMb` 0 omits `--storage-opt` (the caller resolves quota support, as execution-docker does). Staging failures and an image missing locally (`--pull=never`) surface as `setupFailed`, not a throw. An aborted signal rejects with `ExecAbortedError`.
- A prelude failure is trusted only when `/out/.ethos-prelude` exists and the exit code is 97 (setup) or 98 (workspace changed between the before/after listing; one retry, then `setupFailed`). A check that itself exits 97 is a normal failure.
- `stdoutTruncated`/`stderrTruncated` are both set when the 1 MiB ceiling kills the container (either stream may be incomplete); matchers must fail a truncated stream. `junit` is the raw `/out/junit.xml` (null when absent or over 1 MiB); `parseJUnit`'s `{error}` must map to unverifiable before `judgeTestReport`. JUnit5 Open Test Reporting (`<e:events>`) is unsupported: use the legacy XML reporter.
- `readonly` workspaces cannot restore locked files: a plan with both fails closed.
- Env reaches the container by name only (`-e NAME`, value in the docker CLI's own environment, never argv) and is container-only: no host env is forwarded, so the runner's env deny list is narrow by design (NODE_OPTIONS, IFS, PYTHONPATH, PERL5OPT inside the container affect only that check). Header CRLF is not checked (fetch rejects it).
- `diff()` takes the git diff plus the manifest-listing comparison, so a worker that hides edits from git (`update-index --assume-unchanged`, a doctored `.git`) is still seen by path; the git diff text itself can be falsified by a worker-controlled `.git`. Git runs with `core.fsmonitor=false`, `--no-ext-diff`, `--no-textconv`.
- `manifest()` returns `listing` in addition to `sha256`/`gitHead`; pass it back as `baselineManifest`. It throws above 8 MiB of listing.
- SQL: top-level `WITH ... DELETE/UPDATE/INSERT`, `SELECT ... INTO`/`INTO OUTFILE` and side-effect functions pass the text gate; only the driver's read-only execution (PGOPTIONS default_transaction_read_only, `sqlite3 -readonly`, `clickhouse --readonly=1`, mysql `SET SESSION TRANSACTION READ ONLY`) guards them. mysql's DSN is word-split into client options; the clickhouse invocation (`--format CSVWithNames <dsn> --query`) is not exercised against a real server.
