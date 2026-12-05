---
title: "Why does a goal only count as done when checks agreed beforehand pass?"
description: "How verifier-first goals work: locked checks, a Docker sandbox, a cross-family judge, evidence, review, metrics and pruning, and where the guarantees stop."
kind: explanation
audience: user
slug: verifier-first-goals
updated: 2026-12-05
---

An agent that reports "done" has told you what it believes, not what is true. With verifier-first goals, a goal finishes only when checks that a person approved before the work started have passed in a sandbox the worker cannot reach. The worker's own summary is shown as a claim and never as proof.

This page explains the design and its limits. The setting that turns it on is `goals.verifier.mode` (`off`, `optional` or `required`); `off` is the shipped default and keeps today's behaviour.

## Context

A goal is a long task Ethos runs in the background across several attempts. Before this feature, a goal ended when the worker's output satisfied its acceptance criteria as judged by an LLM from the same model family. That fails in two ways: the worker can write a convincing summary of work it did not finish, and a judge from the same family tends to rate the worker's output generously.

Verifier-first goals move the decision to evidence a script produced. The planning turn drafts executable checks (`test`, `command`, `http`, `sql`, `file`) plus rubric items for what a script cannot check. A person approves them. Ethos hashes the approved spec and stores it once in a row the database refuses to change. After every attempt the goal runner, not the worker, runs the checks.

## Discussion

### The verification level says how much to trust "completed"

A goal that ends `completed` or `exhausted` is stamped with one of five levels. A `failed` or `cancelled` goal gets no level (pinned by `verification-level.test.ts`, "non-terminal, failed and cancelled transitions stay NULL"). A surface that shows a completed goal shows the level next to it.

| Level | Meaning |
|---|---|
| `verified` | A locked spec with at least one strong check passed in the sandbox, a cross-family judge passed the rubric, and the worker ran in a sandboxed posture. |
| `verified_host` | As `verified`, but the worker had a host shell (local posture) or the rubric was judged by the worker's own model family. The lock is tamper-evident, not tamper-proof. |
| `human` | A person accepted the goal while it was in `needs_review`. |
| `unverified` | Under `mode: optional`, completed or exhausted with no locked spec because the verifier skipped the goal (a small goal, `verify: false`, a skipped origin or an unlisted personality), or because the goal has null criteria (also under `mode: off`). Also a goal with a spec that has only weak checks. An exhausted goal with a lock is also `unverified`, and so is one that exhausted with no lock under `mode: required` (`unlockedLevel`, `extensions/goal-runner/src/judge.ts`). Under `mode: required` a goal with no lock does not complete on its own: it parks in `needs_review` (see below). |
| `legacy` | `mode: off`, and the goal has acceptance criteria that the older judge scored. This deviates from the original plan, which stamped such a goal `unverified`: with the verifier off the old path is unchanged, so its label is too. |

A goal finished before the feature existed has no level and renders as "—", not as `unverified`; `legacy` renders as "—" too (pinned by `verification-badge.test.ts` in `apps/web`, "renders legacy as a muted dash" and "renders NULL and undefined as a muted dash"). The mapping from sandbox posture and judge family to `verified` or `verified_host` is `levelFor` in `extensions/goal-verifier/src/verdict.ts`, pinned by `verdict.test.ts`. `human` is stamped by `extensions/goal-runner/src/review-decision.ts`, pinned by `review-decision.test.ts` ("accept completes the goal as human-verified"). `unverified` and `legacy` for a goal with no locked spec are stamped by `GoalRunner.judgeAttempt` through `unlockedLevel` in `extensions/goal-runner/src/judge.ts`, pinned by `verification-level.test.ts` ("a skipped goal with legacy criteria completes unverified (verifier on)", "mode off with a finish-only verifier keeps legacy for a goal with criteria", "legacy spec completes as legacy"). An exhausted goal with a lock is stamped `unverified` (pinned by `runner-verify.test.ts`, "a retry on the last attempt exhausts, stamped unverified"). The gate-rejection exhaustion path (`exhaustedLevel` in `index.ts`) follows the same rules, pinned by `runner-verify-modes.test.ts`, "exhausted by the completion gate (exhaustedLevel)".

### Checks have strength, and approval has tiers

A `test` check that reads a JUnit report is strong. A check that only reads an exit code, or a `command` with no output matcher, is weak (`checkStrength` in `extensions/goal-verifier/src/spec.ts`, pinned by `spec.test.ts`). A spec with no strong check needs an explicit "acknowledge weak" from the approver, and its goal completes `unverified`. A creator-authored draft that is auto-approved counts as acknowledged by authoring, so it needs no separate acknowledgement (`needs === 'creator'` in `extensions/goal-verifier/src/review-service.ts`); a higher-tier draft still goes to a person. A creator supplies a spec in the web create form's "Verifier checks" field or with `ethos goals create "<text>" --checks <file.json>`. Both pass `checkCreatorSpec` (`extensions/goal-verifier/src/spec.ts`), the same `validateCheckSpec` a drafted spec passes, and a create that fails it is refused whole (pinned by `creator-spec.test.ts`, `goals-create-verifier.test.ts` and `goals-create-command.test.ts`). A spec passed to the `goal_create` tool is the agent's draft, not the creator's, and needs approval like any other (pinned by `goal-create-verifier.test.ts`, "goal_create saves verifier_spec as an agent draft before onCreated"); a creator T2 spec still parks for an operator (pinned by `creator-spec.test.ts`, "a creator T2 spec parks for an operator").

The approval tier is the highest tier over the checks (`classifyTier`, `extensions/goal-verifier/src/tier.ts`, pinned by `tier.test.ts`).

| Tier | Contains | Who may approve |
|---|---|---|
| T0 | `test`, `command` and `file` checks with no network, no secrets, timeout of 300 s or less | An approver on the surface; a spec the goal's creator wrote locks without a second person (`evaluateApproval`, `review-service.ts`) |
| T1 | Any `http` check, or a `command` with `network: egress` | The same as T0 |
| T2 | Any `sql` check, a `${secrets:NAME}` reference, `allowPrivateNetwork`, or a timeout over 300 s | An operator only: the web admin session or the local CLI |

`GoalReviewService.approveDraft` refuses a T2 spec from a non-operator, and `evaluateApproval` decides who may approve (`extensions/goal-verifier/src/review-service.ts`; pinned by "R5 T2 never from channel" and "decides who may approve, from the draft alone"). A channel button is honoured only from a user id listed in `goals.verifier.channelApprovers.<platform>`, pinned by "R5 channel approver binding". Approval binds the exact revision and hash shown to the approver, so a newer draft cannot be approved by an old card (pinned by "R4 stale approval refused"). By default every agent-drafted spec needs a person. `goals.verifier.autoApprove: t0` lets a strong T0 agent draft lock without one.

Approval waits on the goal row (`awaiting_approval`), so it survives restarts and can wait days. Approving only records the decision. A long-lived host (`ethos serve` or `ethos gateway start`) starts the goal on its next sweep (`startGoalResumeSweep`, `packages/wiring/src/goal-resume-sweep.ts`, pinned by `goal-resume-sweep.test.ts`).

### Upgrading an older goal

A goal that stopped before it had checks can get them late. `ethos goals checks draft <id>`, or the "Draft checks" button on the goal page, runs a planning turn that drafts checks, then parks the goal in `awaiting_approval` for a person (`GoalRunner.draftChecks`, `extensions/goal-runner/src/draft-checks.ts`). Only an `interrupted` or `needs_clarification` goal qualifies, and drafting never locks: even a strong T0 draft under `autoApprove` waits for a person (pinned by `draft-checks.test.ts`, "draftChecks never auto-locks: a strong T0 draft under autoApprove t0 still parks"). A goal that already has a lock is refused, with no retro-lock ("draftChecks refuses a locked goal, a running goal and a missing goal, writing nothing"), as is a goal with mode `off`, the finish-only kill switch or an unlisted personality ("draftChecks overrides a small-goal skip but refuses verifier_off"). Your explicit request does override the small-goal, `verify: false` and origin skips. The CLI waits for the planning turn in the foreground and exits 2 when the goal cannot be drafted (`apps/ethos/src/lib/goal-draft-cli.ts`; pinned by `goals-checks-draft-command.test.ts`, "checks draft exit codes"). The approval screen warns "The workspace was already modified by N attempt(s)" (`workspace_modified:<n>`, `approvalWarnings`, pinned by `describe.test.ts`). After approval the goal continues at the attempt it left off at: an unfinished attempt resumes, otherwise the next one starts (`nextAttemptN`; pinned by "approval after an upgrade continues at the next attempt, not attempt 1").

### The lock cannot be edited, and a mismatch stops the goal

The approved spec, the goal text, the locked test files, the sandbox image, the baseline and the judge panel are hashed into one payload. The row is written by `SQLiteGoalStore.lockChecks`, which refuses a second write, and SQLite triggers `goal_check_locks_no_update` and `goal_check_locks_no_delete` abort any raw `UPDATE` or `DELETE` (`extensions/goal-store/src/schema.ts`; pinned by `verification-store.test.ts`, "R1 lock is write-once"). `verifyLock` in `extensions/goal-verifier/src/lock.ts` recomputes the hash before verification and throws on a mismatch (pinned by `lock.test.ts`, "R2 ..." cases).

### Checks run in a fresh container the worker cannot reach

`DockerCheckSandbox` (`extensions/goal-verifier/src/docker-sandbox.ts`) runs each check in its own container with all capabilities dropped and no Docker socket. The container sees a copy of the workspace with the locked test files restored over it. The runner, not the check, reads the output and applies the matcher; a script cannot print "PASS". `http` checks run on the host through the network-safe fetch, and `sql` checks run read-only in a driver image. Behaviour is pinned by `docker-args.test.ts` and, with Docker available, `docker-sandbox.it.test.ts`.

Editing the test setup does not slip through. If an attempt changes a locked file, a test config, a lockfile or a package manifest outside a metadata allowlist, the attempt gets the flag `test_infra_changed` and goes to review instead of completing (`test-infra.ts`, pinned by `test-infra.test.ts` and `verifier-package-json.test.ts`).

### A judge from another model family reviews the rubric

Rubric items go to a panel with a required judge from a different model family than the worker (`pickCrossFamilyJudge`, `extensions/goal-verifier/src/family.ts`; the panel is fixed in the lock). When the two judges disagree the item is `contested` and never auto-passes (`createJudgePanel`, `panel.ts`; pinned by `panel.test.ts`, "R11 disagreement -> contested"). The judge is the first alias in `goals.verifier.judge.models` whose family differs from the worker's; with that list empty, it is the first `providers` entry whose default `model` is of another family, labelled `provider:<key>` in the lock (`providerJudgeCandidates`, `packages/wiring/src/goal-verification-models.ts`; pinned by `goal-verification-judge-fallback.test.ts`, "no judge.models: the first providers entry of another family is the cross judge"). An explicit list never falls back (pinned by "an explicit judge.models that resolves to nothing does not fall back"). To use a model the family table cannot classify, list a registry alias in `judge.models` and set `goals.verifier.families.<alias>`. With one provider configured, rubric items go to a person unless `goals.verifier.judge.sameFamily: allow` (pinned by "R10 single provider goes to review").

### needs_review, evidence and reopen

A goal parks in `needs_review` when judges disagree, a judge is unavailable, a check could not run for a reason that is not the worker's fault, test infrastructure changed, or a lock mismatched. A person accepts, rejects or retries it from the web, `ethos goals review <id>`, or a slash command. One service, `GoalReviewService` and `decideReview`, sits behind all three (`extensions/goal-verifier/src/review-decide.ts`; pinned by `review-decide.test.ts` and `review-service.test.ts`).

Every criterion result links to evidence rows: check output, the JUnit report, the diff, an HTTP or SQL result, judge rationale and human decisions. The web evidence page and `ethos goals evidence <id> [<evidence id or sha256 prefix>]` show them, with worker-produced rows labelled "claimed by the agent". A criterion backed only by worker evidence is not a pass (`buildVerdict`, `verdict.ts`, pinned by `verdict.test.ts`). Bytes are redacted for secrets and PII before storage (`EvidenceStore.put`, pinned by `evidence-store.test.ts`) and live under `~/.ethos/goals/evidence/`, apart from `~/.ethos/cas`, so `ethos cas gc` never touches them. Evidence and reopen keep working when the mode is later set to `off` (pinned by `goals-history-command.test.ts`, "mode off: past goals keep evidence and reopen", and `goal-history.test.ts`, "records a reopen of a completed goal, once").

If a completed goal turns out not to be done, `ethos goals reopen <id> --reason <text>` records it. The goal stays `completed`, and the false-done metric counts it. A goal can be reopened once (`reopen` in `review-service.ts`, pinned by "a second reopen is refused").

### Metrics show whether it works

`ethos goals metrics [--since <days>]` and the web strip report the false-done rate (reopens over completed goals), the share of eligible goals with an executable check, review and approval minutes, the contested rate and the test-infra rate. `computeVerifierMetrics` (`extensions/goal-verifier/src/metrics.ts`) only reads the store; `metrics.test.ts` pins it. The window is selected in SQL (`MetricsGoalStore.metricsWindow`, `extensions/goal-store/src/metrics-store.ts`; pinned by `metrics-store.test.ts`), so there is no cap on the number of goals counted. The metrics read the `goals.db` they are given; see the limitation on team loops below.

### Pruning evidence is a manual, bounded step

```
ethos goals evidence prune [--older-than <days>] [--dry-run]
```

The command never runs automatically, like `ethos cas gc`. It selects terminal goals only (completed, exhausted, failed, cancelled; `terminalGoals` in `extensions/goal-verifier/src/terminal-goals.ts`, pinned by `terminal-goals.test.ts`). Neither the CLI nor the web passes goal ids: `EvidenceStore.prune` reads the terminal goals itself once it holds the lock, so a goal resumed while prune waited is left alone (pinned by `goals-evidence-prune.test.ts`, "hands the pruner an age and a mode and no goal list", and `goal-evidence-lock.test.ts`, "a goal resumed while prune waits for the lock is not pruned"). The web settings page has the same dry run and confirm (`goals.evidence.prune`, pinned by `wire-goals-prune.test.ts`). The age defaults to `goals.verifier.evidenceRetentionDays` (180). `EvidenceStore.prune` marks rows purged but keeps the row, its hash and the verdict. It deletes a blob only when no other live row references the hash, and it never touches a lock payload or a baseline row (`extensions/goal-verifier/src/evidence-store.ts`; pinned by `evidence-store.test.ts`, "prune keeps lock payload and shared blobs"; `evidence-prune.test.ts`, "dryRun reports the same counts and changes nothing" and "P8: a second prune finds nothing left to purge"). A purged row is refused when read (HTTP 410 from the web API, pinned by `goal-evidence.test.ts`, "a purged blob is 410"; `NOT_FOUND` from `readEvidenceText` in the CLI, pinned by `goals-evidence-command.test.ts`, "purged, missing and tampered bytes are errors with the web meaning") while its metadata stays visible. When another live row names the same content, the bytes stay on disk for that row and the command reports them as kept. `--dry-run` prints the counts and changes nothing.

Prune takes one lock across processes (`LockedEvidenceStore`, `packages/wiring/src/goal-evidence-lock.ts`, pinned by `goal-evidence-lock.test.ts`). Rows are marked purged before bytes are removed, so a disk failure can leave orphan bytes but never a live row without bytes (pinned by `evidence-store.test.ts`, "prune marks rows purged before removing bytes and surfaces a remove failure afterwards").

## Trade-offs

The feature costs setup and Docker. In `optional` mode a goal skips it (`needsApproval` in `extensions/goal-verifier/src/verifier.ts`) when the creator passes `verify: false` (the web "Skip verification" checkbox, `/goal --quick` or `ethos goals create --quick`, or `goal_create { verify: false }`), when it has one attempt and a budget at or below `goals.verifier.smallGoalUsd`, or when its origin is in `goals.verifier.skipOrigins`. The first three apply in `optional` mode only. In every mode a goal whose personality is not in `goals.verifier.personalities` is skipped, and an empty list means every personality (`needsApproval`, `verifier.ts`, and `resolveGoalVerifier`, `packages/config/src/builders/goal-verifier.ts`; pinned by `verifier-approval.test.ts`, "a personality outside the list skips with no reason", and `goal-verifier-config.test.ts`, "an empty personalities value means every personality"). A personality created later is not verified until it is added to a non-empty list. Under `optional`, a skipped goal completes `unverified`, and the badge says so (pinned by `verification-level.test.ts`, "a skipped goal with legacy criteria completes unverified (verifier on)"). Under `mode: required` nothing completes without a locked spec or a person: any goal with no lock (only an unlisted personality skips under `required`; the small-goal skip is `optional`-only) parks in `needs_review` (`REQUIRED_NO_LOCK` in `judgeAttempt`, `extensions/goal-runner/src/index.ts`; pinned by `runner-verify-modes.test.ts`, "required mode + legacy criteria that converge still park (no lock, no auto-complete)" and "required mode + null criteria parks for review without judging (H1)").

### Limitations

Each item has no enforcer in code; treat the guarantees above as no stronger than these allow.

- **Foreground CLI create.** `ethos goals create` runs the goal in that process until it stops or waits on a person; Ctrl-C leaves it `interrupted` (after the next host's orphan sweep), and it resumes from the web or `/goal resume`.
- **Spec conflicts are refused.** A create that combines a spec with acceptance criteria or with `verify: false` is refused (`checkCreatorSpec`), as is a spec for a personality the verifier skips. A `--checks` goal that also meets a skip rule (one attempt with a small budget, or a skipped origin) is skipped as `needsApproval` says, and its spec is never locked.
- **Upgraded goals.** The baseline of a goal upgraded with `checks draft` is captured after earlier attempts changed the workspace, so a `fail_to_pass` check may already pass and fail its baseline condition; the approval screen warns about it.
- **Local posture.** A worker with a host shell can stop Ethos, edit `goals.db` and recompute the lock hash. That is why such goals max out at `verified_host`. A fix needs signing by a separate process.
- **In-process forgery.** The locked test imports worker source, so worker code can write the JUnit report itself. A check proves the tests the approver saw passed in a clean sandbox, not that the worker's code is honest.
- **Dependency changes.** A goal whose worker adds or bumps a dependency fails `test_infra_changed`. Approve such a goal with a check that does not depend on the change, or run it unverified.
- **Indirect scripts.** A script that `run` calls (`./test.sh`, a Makefile) is not watched. Lock what `run` executes.
- **Docker.** Without Docker, executable checks are unverifiable and the goal goes to review. No CI job runs the Docker integration tests, and the sandbox's freeze step (the script that stops every check process before the report is read) is pinned only by those tests (`docker-sandbox-it-*.ts` in `extensions/goal-verifier`), which run locally behind `ETHOS_TEST_DOCKER_IMAGE`. Docker Desktop's storage driver cannot cap disk, so set `diskMb` to 0 there and a check can fill the container layer until its timeout.
- **SQL drivers.** The MySQL and ClickHouse invocations are pinned only by tests of the generated command, never against a real server.
- **Which host starts a goal.** With `ethos serve` and the gateway both running on one state directory, whichever sweeps first starts it. `ethos boot` runs no sweep for its bot loops, and `ethos goals` reads only `gateway.lock`, so its "no host running" note can be wrong while only `ethos serve` is up.
- **Lost reviewer note.** A note typed with a retry decision is held in memory until the retry starts; a host crash in between loses it.
- **Goals started from `ethos boot` or onboarding.** `ethos boot` registers no goal cards or notifications for its bot loops, and `ethos serve` in onboarding mode exposes neither the review service nor `resumeApproved` until it restarts, so goals approved there do not resume until then.
- **Team goals on channels.** A T2 approval never posts a card with buttons on a channel (text only); an operator approves it in the web UI or the CLI.
- **Web settings validation.** Saving Settings validates the `goals.verifier` block against the loader's bounds, but other `config.yaml` blocks are not loader-validated when the web writes them.
- **Evidence at rest.** Only literal secret values and known token patterns are scrubbed. Locked test files are stored raw so the lock can hash them.
- **Pruning.** The lock that serializes prune and evidence writes across processes is an advisory file lock.
- **Metrics scope.** A team loop that keeps its own data directory has its own `goals.db`, and its goals are not aggregated (stated in `metrics.ts`; no enforcer).
- **Orphan evidence.** A crash or a failed delete between marking rows purged and removing bytes leaves bytes no row names. Nothing reclaims them: no garbage collection covers `goals/evidence`.
- **Freeze failures count as `limit`.** When the freeze step cannot settle, only a docker CLI that fails to spawn (or exit 125) is `infra`. A daemon error, or a container that is stopped or gone, makes `docker exec` exit 1 on Docker 27, the same code a worker-killed freezer gives, so it is reported as `limit` (`freeze` in `extensions/goal-verifier/src/docker-sandbox.ts`). Both end as unverifiable and go to review, never a pass.
- **Forced `infra`.** A worker can make a sandbox check end with an `infra` setup result, for example by killing processes in the container. The goal then goes to review. It cannot pass that way, but it can be parked.
- **Non-UTF-8 fixtures.** Locked files are stored as decoded UTF-8 text, so a non-UTF-8 fixture does not round-trip byte-exact: the lock hashes the decoded text (header of `extensions/goal-verifier/src/evidence-store.ts`; no enforcer).
- **Unreadable `package.json`.** The sandbox decodes files as UTF-8, so the text of an invalid-UTF-8 `package.json` never matches the digest of its raw bytes; when it changes the goal fails closed as unverifiable and goes to review (`unboundReads` in `extensions/goal-verifier/src/package-binding.ts`, `readFiles` in `docker-sandbox.ts`; no test pins this case).
- **Forged CLI lines.** The evidence and review lines the CLI prints for titles, ids, statuses and evidence text are one line each (`oneLine`, `apps/ethos/src/lib/goal-review-cli.ts`, pinned by `goals-evidence-lines.test.ts`). The body of one evidence blob (`ethos goals evidence <id> <sha>`) is printed with control characters stripped but newlines kept (`plain`, same file), so stored worker output can contain lines that look like CLI output. Read a blob as data, not as the command's own report.
- **Export query masking.** The verified-goal export masks every query value of a `scheme://` URL inside an executable check (`maskUrlQueries`, `extensions/goal-verifier/src/export.ts`; pinned by `export-round1.test.ts`, "M2"). It does not mask a bare query parameter with no `=`, a query string built outside a URL (`curl --data-urlencode token=...`, a form-encoded http `body`), or the check and rubric descriptions and the goal text, which are only secret- and PII-scrubbed. It also does not match a URL scheme longer than 32 characters, so such a URL keeps its query (pinned by `export-round1.test.ts`, "m7"). Review an export before sharing it outside the team.
- **No `already_passing` warning.** The approval card never warns that a `fail_to_pass` check already passes before the work starts, because nothing runs the checks before attempt 1 (`packages/wiring/src/goal-verification.ts`, limitations; no enforcer). Read each check yourself: a check that passes on the untouched workspace proves nothing.
- **Docker Desktop.** Ethos ships no seccomp profile of its own, and on Docker Desktop the container may run with seccomp unconfined.

## See also

- [Ask a running goal](../how-to/ask-a-running-goal.md)
- [Learning inbox](learning-inbox.md)
- [Secrets architecture](secrets-architecture.md)
- [`extensions/goal-verifier` README](../../../../extensions/goal-verifier/README.md)
- [`extensions/goal-runner` README](../../../../extensions/goal-runner/README.md)
