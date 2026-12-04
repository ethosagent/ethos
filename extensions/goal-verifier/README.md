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

Rules are pinned by `src/__tests__/spec.test.ts`. Limitations: the SQL gate is a conservative, dialect-free text check, not a parser. It refuses, anywhere in the text: any comment (`--`, `/*`), `\r`, any `;` except one trailing, backslash, `#`, backtick and dollar quotes (`$$`, `$tag1$`), so a legitimate literal containing those is refused too; the query must then start with SELECT or WITH (case-insensitive). It does not stop a data-modifying CTE such as `WITH x AS (DELETE ... RETURNING *) SELECT ...`; only read-only execution (read-only transaction or `-readonly` driver flags, D5) guards that. Env names must match `^[A-Za-z_][A-Za-z0-9_]{0,63}$` and may not match `CHECK_ENV_DENY_RE` (`LD_*`, `DYLD_*`, `DOCKER_*`, `BUILDX_*`, `BUILDKIT_*`, `COMPOSE_*`, `XDG_*`, `SSH_*`, proxies, `BASH_ENV`, `ENV`, `PATH`, `HOME`, `SHELL`, `TMPDIR`); header names must be RFC 7230 tokens.

## Check sandbox (`DockerCheckSandbox`)

Behaviour is pinned by `docker-args.test.ts`, `tar.test.ts`, `manifest-listing.test.ts` (pure) and `docker-sandbox.it.test.ts` (Docker-gated: needs a daemon plus `ETHOS_TEST_DOCKER_IMAGE`, a local digest-pinned image with bash and GNU coreutils/findutils; `ETHOS_TEST_DOCKER_GIT_IMAGE` adds the git cases). No CI job runs the IT file (no workflow runs Docker tests); run `ETHOS_TEST_DOCKER_IMAGE=debian@sha256:<digest> ETHOS_TEST_DOCKER_GIT_IMAGE=node@sha256:<digest> pnpm vitest run extensions/goal-verifier/src/__tests__/docker-sandbox.it.test.ts` locally.

Lifecycle (decisions P19): `docker create` (idle PID 1, hardened flags) -> `docker start` -> `docker exec` prelude (copy `/src` to `/work`, overlay `/locked`, R13 stability check) -> `docker exec` the check -> `docker cp` the junit out as a tar stream -> `docker rm -f`.

- Setup is decided by the docker CLI's exit code for create/start and by the prelude exec's exit code (0 ok, 98 workspace changed, else setup failure). A check runs after the prelude, so nothing it prints, writes or exits with (97, 98, 125, a fake marker) can make `setupFailed`. A directory or a symlinked parent at a locked path is a worker-made setup failure: D3 must treat it as `fail` plus `test_infra_changed`, not as an unverifiable verifier fault.
- `/work` and `/out` live on the container layer (created by one `mkdir -m 1777` as uid 0 of the cap-dropped container, before the check), not on host mounts. The only host paths the container sees are the workspace (`/src`, ro) and the locked files the runner staged (`/locked`, ro, unique per run, removed in `finally`). No host path the worker wrote is ever opened: `docker cp` returns a tar and `tar.ts` accepts exactly one regular file named `junit.xml` (<= 1 MiB; symlink, FIFO, directory and extension headers are refused), bounded by a byte cap, a timeout and the abort signal.
- The workspace mount is vetted by `vetBindMountSource` (execution-docker): forbidden roots, macOS aliases, realpath, and the ethos home (a workspace that is, lives in or contains it is refused).
- `--storage-opt size=<diskMb>m` is passed when `diskMb > 0`. It needs a daemon whose storage driver supports it (overlay2 on xfs with pquota, btrfs, zfs); Docker Desktop's driver refuses it, `docker create` fails and every run is a setup failure, so pass 0 there (the caller resolves support). With 0 a check can fill the container layer until its timeout. Staging failures and an image missing locally (`--pull=never`) surface as `setupFailed`, not a throw. An aborted signal rejects with `ExecAbortedError`.
- `stdoutTruncated`/`stderrTruncated` are both set when the 1 MiB ceiling kills the container; matchers must fail a truncated stream. `junit` is the raw file (null when absent, refused or over 1 MiB); `parseJUnit`'s `{error}` must map to unverifiable before `judgeTestReport`. JUnit5 Open Test Reporting (`<e:events>`) is unsupported: use the legacy XML reporter. Checks write `/out/junit.xml`.
- `readonly` workspaces cannot restore locked files (a plan with both fails closed), run on the live `/src`, and have no R13 stability check: only snapshot mode is stable. Needs bash and GNU coreutils/findutils in the image (`find -printf`, `cp -a -t`, `sha256sum -z`): alpine/busybox is unsupported; the diff text also needs git.
- Env reaches the container by name (`-e NAME`, value in the docker CLI's environment, never argv). The docker CLI gets a minimal base env (PATH, HOME, DOCKER_*, XDG_RUNTIME_DIR from the host) plus the declared names; `DOCKER_*`, `BUILDX_*`, `BUILDKIT_*`, `COMPOSE_*`, proxies, `XDG_*`, `SSH_*`, `PATH`, `HOME` and friends are refused by `validateCheckSpec` and again by `assertEnvNames` before any docker call. Secrets are visible to `docker inspect` on the host and to the code under test.
- `manifest()` returns `listing`: NUL-separated `path, type, mode, size, sha256` records of EVERY path under the workspace (`.git` included; a symlink's digest is its target), sorted. `sha256` hashes it. `diff()` computes `changedPaths` ONLY by comparing the baseline listing with a fresh one (no git, no mtime), and throws on an empty or malformed baseline: D3 must map that to unverifiable and must store the baseline tamper-proof. `.git` entries appear in `changedPaths` like any other path. It throws above 64 MiB of listing and on an unreadable file. Limitation: output is decoded as UTF-8, so two file names that differ only in invalid UTF-8 bytes alias to the same listed name (a change to one of them can be masked by the other).
- The git diff TEXT runs in a `--network none`, ro-`/src` utility container with no secrets and capped output, with `GIT_CONFIG_NOSYSTEM`, `GIT_CONFIG_GLOBAL=/dev/null`, `core.fsmonitor=false`, `core.hooksPath=/dev/null`, `core.attributesFile=/dev/null`, `--no-ext-diff`, `--no-textconv`. A repo-local `.git/config` filter plus `.gitattributes` can still execute inside that contained container and can only affect the display text, never `changedPaths`.
- A daemon that dies mid-check surfaces as the check's non-zero exit (fails closed), not as `setupFailed`. `uid`/`gid` must be > 0.
- `runHttpCheck`: a request carrying a `${secrets:...}` reference in the URL, a header or the body follows no redirect (a 3xx is an error result); otherwise safeFetch's default applies.
- SQL: top-level `WITH ... DELETE/UPDATE/INSERT`, `SELECT ... INTO`/`INTO OUTFILE` and side-effect functions pass the text gate; only the driver's read-only execution (PGOPTIONS default_transaction_read_only, `sqlite3 -readonly`, `clickhouse --readonly=1`, mysql `SET SESSION TRANSACTION READ ONLY`) guards them. mysql's DSN is a `[client]` option-file body read through `--defaults-extra-file=<(printf ...)` (quoted, no password in argv); the clickhouse invocation (`--format CSVWithNames <dsn> --query`) is not exercised against a real server.
