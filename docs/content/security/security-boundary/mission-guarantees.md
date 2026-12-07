---
title: "What does the mission safety envelope guarantee, and where does each guarantee stop?"
description: "The 24 G-MSN guarantee rows for missions: the enforcing file and symbol, what each does not cover, and the tests that pin it."
kind: explanation
audience: shared
updated: 2026-12-07
---

## Context

A [mission](../../using/explanation/missions.md) is a long-running, owner-chartered job that acts on its own, so a bypass of its limits is a vulnerability Ethos owns. These 24 rows are part of the register on [What does Ethos guarantee?](../security-boundary.md#register) and follow it in document order. They use the same fields: claim, enforcing code, what is not covered, the tests that pin it, and what to add yourself. Mission limits that are not rows are listed in the mission section of [Gaps, disclosed](beyond-the-register.md#gaps).

## Discussion

### G-MSN-GRANT — Mission tool calls stay inside the grant {#g-msn-grant}

- **Claim.** Every tool call in a mission session runs only if its classified effect is inside the charter's grant at the mission's level. A tool with no classification is refused, and the refusal is written to the audit trail before the call is skipped. The tools that read the owner's private memory and session history (`memory_read`, `team_memory_read`, `team_memory_search`, `session_search`, `session_list_by_date`, `get_session_events`, `get_observability`, `get_error_log`) are refused outright for a mission, and the turns a mission starts (a wake, a report and a goal attempt) are run with `skipMemoryPrefetch`, so the personality's memory is not loaded into their prompt.
- **Enforced at.** [`grant-gate.ts:255`](https://github.com/ethosagent/ethos/blob/main/extensions/mission-runner/src/act/grant-gate.ts#L255) (`decideMissionCall`), [`grant-gate.ts:133`](https://github.com/ethosagent/ethos/blob/main/extensions/mission-runner/src/act/grant-gate.ts#L133) (`grantCovers`), [`grant-gate.ts:318`](https://github.com/ethosagent/ethos/blob/main/extensions/mission-runner/src/act/grant-gate.ts#L339) (`createMissionGrantGate`, which appends `tool_blocked` before it refuses), [`tool-meta.ts:156`](https://github.com/ethosagent/ethos/blob/main/extensions/mission-runner/src/act/tool-meta.ts#L157) (`STATIC_TOOL_META`) and [`tool-meta.ts:185`](https://github.com/ethosagent/ethos/blob/main/extensions/mission-runner/src/act/tool-meta.ts#L192) (the `private_read` refusal). The memory prefetch is skipped by `createMissionWakeTurn` (`packages/wiring/src/mission-wake-turn.ts`), `createMissionReportTurn` (`mission-report-turn.ts`) and `createGoalAttempt` for an origin `mission:<id>` (`goal-attempt.ts`).
- **Explicitly not covered.** What the box does with data it was allowed to read: the posture does not check that the box has no network egress (see G-MSN-POSTURE). A shell command is classified by a regular expression that catches the common mistakes (`python -c`, a script written a line earlier and GET-based exfiltration get past it); the box is the boundary, not the regex. MCP tools are refused by name, not inspected. The file tools `read_file`, `write_file`, `patch_file`, `search_files`, `render_file`, `render_image`, `render_pdf`, `render_ui` and `world_export` run on the host (`ScopedFsImpl`, not the box), so a mission goal is refused them with `host_fs`: `HOST_FS_TOOLS` in `tool-meta.ts` is the refusal, and `MissionActBinding.toolset` (`packages/wiring/src/mission-act-binding.ts`) also leaves the four basic ones out of the goal's toolset. A mission edits files through `terminal`, `run_code`, `run_tests` and `lint`, which run in the box. A coding agent run through ACP edits inside its own box, so the ACP gate reads `ACP_TOOL_META` (`mission-act-wiring.ts`), where these tools are not refused. The planning phase of a goal loses `read_file` and `search_files` too. A coding agent run for a mission (see G-MSN-ACP) is not an Ethos turn, so `skipMemoryPrefetch` does not apply to it.
- **Verify it yourself.** `extensions/mission-runner/src/__tests__/mission-grant-gate.test.ts`, `mission-blocked-audit.test.ts` and `mission-posture.test.ts` ("private reads are refused for missions"), `packages/wiring/src/__tests__/mission-wake-turn.test.ts`, `mission-report-turn.test.ts` ("passes skipMemoryPrefetch") and `goal-audience.test.ts` ("createGoalAttempt skipMemoryPrefetch"), plus `packages/wiring/src/__tests__/mission-tool-census.test.ts` (every registered tool has a classification, and every tool with `capabilities.fs_reach` is refused, `process_*` as `host_process` because they read the HOST process registry) and `mission-gate-first.test.ts`. For `host_fs`: `mission-grant-gate.test.ts` ("host file tools are refused host_fs"), `mission-act-wiring.test.ts` ("a mission goal strips the host file tools", "ACP_TOOL_META") and `mission-act-ethos-coder.test.ts` (a real goal turn: the host write never happens).
- **If you need more.** Name the smallest grant that does the job, and run the mission on a provider whose box has no network.

### G-MSN-SESSION — A mission session is never passed through unresolved {#g-msn-session}

- **Claim.** A session that is shaped like a mission's or a goal's but resolves to no mission is refused, never treated as an ordinary session.
- **Enforced at.** [`grant-gate.ts:30`](https://github.com/ethosagent/ethos/blob/main/extensions/mission-runner/src/act/grant-gate.ts#L30) (`UnresolvedSessionError`, which the gate answers with `unresolved_session`). The resolver that throws it is `createMissionSessionResolver` in `packages/wiring/src/mission-act-wiring.ts`; that file is not a kernel path, so it is named here and not linked.
- **Explicitly not covered.** A session whose key and tag carry no mission shape at all is an ordinary session by definition; this row covers the shapes the resolver knows.
- **Verify it yourself.** `extensions/mission-runner/src/__tests__/mission-grant-gate-unresolved.test.ts` and `packages/wiring/src/__tests__/mission-act-wiring.test.ts`.
- **If you need more.** Run missions on a personality of their own so no ordinary session shares its tools.

### G-MSN-LEVEL — A level bounds the kind of effect {#g-msn-level}

- **Claim.** A mission's level bounds what it may do: L0 plans and reports, L1 adds work in the box and pull requests, and L2 to L4 add merges, deploys, creates and spend. L0 to L3 are available in this release and L4 is not, so a charter above L3 is refused at save, at load and on every call.
- **Enforced at.** [`grant-gate.ts:55`](https://github.com/ethosagent/ethos/blob/main/extensions/mission-runner/src/act/grant-gate.ts#L55) (`LEVEL_ACTION_CLASSES`), [`charter.ts:341`](https://github.com/ethosagent/ethos/blob/main/extensions/mission-runner/src/charter.ts#L341) (`MAX_AVAILABLE_LEVEL`), [`charter.ts:350`](https://github.com/ethosagent/ethos/blob/main/extensions/mission-runner/src/charter.ts#L350) (`checkCharterAgainstConstitution`) and [`guard.ts:64`](https://github.com/ethosagent/ethos/blob/main/extensions/mission-runner/src/act/guard.ts#L64) (`MissionActGuard.check`).
- **Explicitly not covered.** L2 to L4 tool bodies (merge, deploy, create) were not audited beyond their grant classification; the cap was raised to 3 by owner decision, and L4 (create) stays unreachable. Raising `MAX_AVAILABLE_LEVEL` again is a release decision that needs its own review.
- **Verify it yourself.** `extensions/mission-runner/src/__tests__/mission-level-classes.test.ts`, `charter-level-cap.test.ts` and `mission-act-guard.test.ts`.
- **If you need more.** Keep `missions.maxLevel` in the constitution at the level you have reviewed.

### G-MSN-ACTIVE — A mission acts only while it is allowed to {#g-msn-active}

- **Claim.** A mission acts only while it is active, missions are enabled, its charter is valid and unexpired, and its row does not exceed the charter. Turning `missions.enabled` off stops it at the next tick or call.
- **Enforced at.** [`guard.ts:64`](https://github.com/ethosagent/ethos/blob/main/extensions/mission-runner/src/act/guard.ts#L64) (`MissionActGuard.check`, run on every call) and [`runner.ts:132`](https://github.com/ethosagent/ethos/blob/main/extensions/mission-runner/src/runner.ts#L132) (`MISSIONS_DISABLED`, the kill switch).
- **Explicitly not covered.** A call that is already running when the switch is turned off finishes; the next one is refused. The tick-hang guard is per process.
- **Verify it yourself.** `extensions/mission-runner/src/__tests__/mission-act-guard.test.ts` and `mission-kill-switch.test.ts`.
- **If you need more.** Pause the mission first, then turn the switch off.

### G-MSN-IRREV — Irreversible effects need an explicit, capped grant {#g-msn-irrev}

- **Claim.** An irreversible class (payment, outbound message, delete of something the mission does not own, domain purchase, DNS change) needs L4 and a `hardline_allowed` entry whose cap covers the amount. A paid `service_create` is judged as a payment. An amount the gate was not given is not shown to be under the cap.
- **Enforced at.** [`grant-gate.ts:66`](https://github.com/ethosagent/ethos/blob/main/extensions/mission-runner/src/act/grant-gate.ts#L66) (`irreversibleClassOf`), [`grant-gate.ts:133`](https://github.com/ethosagent/ethos/blob/main/extensions/mission-runner/src/act/grant-gate.ts#L133) (`grantCovers`) and [`grant-gate.ts:201`](https://github.com/ethosagent/ethos/blob/main/extensions/mission-runner/src/act/grant-gate.ts#L201) (the `service_create` payment judgement). The taint refusal below is the tools' own (`refuseIfTainted`, `extensions/tools-missions/src/taint.ts`), not this gate's.
- **Explicitly not covered.** The service cost is the caller's estimate unless the provider returns a quote. This gate does not check taint: core does not pass run taint into `before_tool_call`, so a run that read untrusted content is refused an irreversible tool only by the tool's own `refuseIfTainted` (`mission_schedule` and a paid `service_create`; see the mission limitations under Gaps). L4 is not available in this release.
- **Verify it yourself.** `extensions/mission-runner/src/__tests__/mission-irreversible.test.ts`, `extensions/tools-missions/src/__tests__/mission-taint.test.ts` (the taint refusal) and `packages/wiring/src/__tests__/mission-l4-create.test.ts`.
- **If you need more.** Leave `hardline_allowed` empty. An empty list means no irreversible effect is ever allowed.

### G-MSN-HARDLINE — The hardline holds on mission loops, in every mode {#g-msn-hardline}

- **Claim.** A hardline command, a command substitution, a smart-reviewer deny and a personality deny rule are refused on a mission loop whatever the mission's mode, YOLO included. The YOLO decider never sees them.
- **Enforced at.** [`yolo.ts:99`](https://github.com/ethosagent/ethos/blob/main/extensions/mission-runner/src/yolo.ts#L99) (`MissionAutoDecider`, which answers only what the approval predicate hands it). The consult points that keep these refusals ahead of it are `hardlineReason` and `createDangerPredicate` in `packages/wiring/src/danger-predicate.ts` and `enforceBeforeToolCall` in `packages/core/src/agent-loop/stages/per-call-enforcement.ts`; G-APP owns those two files.
- **Explicitly not covered.** The hardline is a pattern list; G-APP's not-covered field applies unchanged.
- **Verify it yourself.** `packages/wiring/src/__tests__/mission-hardline-absolute.test.ts` and `mission-yolo-deny-rule.test.ts`.
- **If you need more.** Add personality deny rules for the commands you never want, in any mode.

### G-MSN-YOLO — YOLO is on only when the mission and the machine both say so {#g-msn-yolo}

- **Claim.** YOLO is active only when the mission's mode is `yolo` and the constitution's `missions.allowYolo` is true, read on every call and at every level. A YOLO allow happens only after its `decision` row (actor `mission:auto`) is written; an allow whose row cannot be written is refused. With `allowYolo` off, a YOLO charter is refused `yolo_not_allowed` and a running one pauses.
- **Enforced at.** [`yolo-active.ts:4`](https://github.com/ethosagent/ethos/blob/main/extensions/mission-runner/src/yolo-active.ts#L4) (`yoloActive`), [`yolo.ts:99`](https://github.com/ethosagent/ethos/blob/main/extensions/mission-runner/src/yolo.ts#L99) (`MissionAutoDecider`), [`yolo.ts:184`](https://github.com/ethosagent/ethos/blob/main/extensions/mission-runner/src/yolo.ts#L184) (`#allow`) and [`charter.ts:360`](https://github.com/ethosagent/ethos/blob/main/extensions/mission-runner/src/charter.ts#L360) (`yolo_not_allowed`).
- **Explicitly not covered.** YOLO removes the owner's approval, not the grant: an out-of-grant call is still refused. YOLO at L4 is gated correctly and pinned per level, but unreachable while L4 is not available.
- **Verify it yourself.** `extensions/mission-runner/src/__tests__/charter-yolo-gate.test.ts` (each level, `allowYolo` on and off), `mission-yolo-never-waits.test.ts`, and `packages/wiring/src/__tests__/yolo-decision-log.test.ts` and `yolo-standard-mode.test.ts`.
- **If you need more.** Keep `allowYolo` false until you have read a mission's `decision` rows in standard mode.

### G-MSN-APPROVE — An owner approval allows one call, as shown {#g-msn-approve}

- **Claim.** An owner approval allows exactly one retried call with the same tool, arguments hash, item, spec and grant version, within 24 hours. Text that cannot be stored whole cannot be approved, and a card-overflow approval needs a surface that shows the full text. Bidi overrides and zero-width characters in arguments are escaped, so what the owner reads is what runs.
- **Enforced at.** [`questions.ts:645`](https://github.com/ethosagent/ethos/blob/main/extensions/mission-runner/src/tell/questions.ts#L645) (`takeApproval`), [`questions.ts:294`](https://github.com/ethosagent/ethos/blob/main/extensions/mission-runner/src/tell/questions.ts#L294) (`tooLong`), [`questions.ts:210`](https://github.com/ethosagent/ethos/blob/main/extensions/mission-runner/src/tell/questions.ts#L210) (`seesFullText`), [`approval-text.ts:15`](https://github.com/ethosagent/ethos/blob/main/extensions/mission-runner/src/act/approval-text.ts#L15) (`argsShaOf`) and [`approval-text.ts:26`](https://github.com/ethosagent/ethos/blob/main/extensions/mission-runner/src/act/approval-text.ts#L26) (`argText`).
- **Explicitly not covered.** Whether the owner reads the card. Voice, meeting and call capture never approve (a yes by voice expires after 60 seconds).
- **Verify it yourself.** `extensions/mission-runner/src/__tests__/questions-binding.test.ts`, `questions.test.ts` and `format-chars.test.ts`.
- **If you need more.** Approve on the web, where the whole text is shown.

### G-MSN-OWNER — Only owner actors change what a mission may do {#g-msn-owner}

- **Claim.** Only an owner actor (`owner:<platform>:<id>`, `web:admin`, `cli`) may widen a charter, raise level or mode, activate, leave an owner or charter pause, decide questions, adopt ideas or undo an action. A mission, `system` or a client actor is refused.
- **Enforced at.** [`actor.ts:43`](https://github.com/ethosagent/ethos/blob/main/extensions/mission-runner/src/actor.ts#L43) (`isOwnerActor`), [`state-machine.ts:159`](https://github.com/ethosagent/ethos/blob/main/extensions/mission-runner/src/state-machine.ts#L159) (`mayLeave`), [`charter-service.ts:166`](https://github.com/ethosagent/ethos/blob/main/extensions/mission-runner/src/charter-service.ts#L166) (`save`) and [`action-ledger.ts:490`](https://github.com/ethosagent/ethos/blob/main/extensions/mission-runner/src/act/action-ledger.ts#L490) (`undo`).
- **Explicitly not covered.** The CLI tells an agent's shell from the owner's by an environment tripwire (`agentShellGuard`), which `env -u` defeats; an external coding agent in the owner's own terminal acts as the owner there. The box, not the tripwire, is the boundary.
- **Verify it yourself.** `extensions/mission-runner/src/__tests__/charter-widening-owner.test.ts`, `charter-review-fixes.test.ts`, `state-machine-hardening.test.ts`, `single-owner.test.ts` and `action-ledger-undo-codes.test.ts`.
- **If you need more.** Keep coding agents out of the terminal where you run `ethos missions`.

### G-MSN-CHARTER — The charter file has one writer, and an outside edit pauses the mission {#g-msn-charter}

- **Claim.** Only `MissionCharterService` writes `missions/<id>/charter.yaml`, through Storage. A turn's Storage cannot read or write it. If the file changes any other way, the mission pauses with `charter_changed_outside_service` at the next check, and the edited file grants nothing until the owner re-saves.
- **Enforced at.** [`charter-service.ts:172`](https://github.com/ethosagent/ethos/blob/main/extensions/mission-runner/src/charter-service.ts#L172) (`saveLocked`, the only write), [`charter-service.ts:478`](https://github.com/ethosagent/ethos/blob/main/extensions/mission-runner/src/charter-service.ts#L478) (`load`, which returns `null` for a file whose SHA-256 is not the row's) and [`charter-service.ts:499`](https://github.com/ethosagent/ethos/blob/main/extensions/mission-runner/src/charter-service.ts#L499) (`revalidate`, which pauses on the mismatch). The turn boundary is `STATE_DIR_DENY_ENTRIES` (`'missions'`) in `packages/storage-fs/src/sensitive-paths.ts`; the record is [ADR 0014](https://github.com/ethosagent/ethos/blob/main/docs/decisions/0014-mission-charter-single-writer.md).
- **Explicitly not covered.** A write by a turn's `terminal` tool, another process tool or a hand edit is detected at the next `revalidate` or `load`, not prevented, because those writes do not go through Storage. The file is on disk until that check runs. The write lock `missions.write.lock` is advisory and covers one machine.
- **Verify it yourself.** `extensions/mission-runner/src/__tests__/single-owner.test.ts` ("only MissionCharterService writes missions/<id>/charter.yaml"), `charter-review-fixes.test.ts` ("a hand edit that widens pauses with charter_changed_outside_service and an event"), `charter-cas.test.ts` and `packages/storage-fs/src/__tests__/state-dir-deny.test.ts`.
- **If you need more.** Keep coding agents out of the terminal where you run `ethos missions`, and keep the data directory writable only by the account that runs Ethos.

### G-MSN-SURFACE — Each surface may do only what it is scoped to {#g-msn-surface}

- **Claim.** A bearer API key reaches only nine scoped mission methods; creating, starting, stopping, widening and settings are cookie-only. A key's pause, resume and undo are recorded with its key id. An MCP or ACP client can only read, pause, skip a question, and save a draft charter that an owner must activate: it can never answer with an option, resume, undo or widen, and each of those is refused `owner_surface_required`.
- **Enforced at.** [`dual-auth.ts:132`](https://github.com/ethosagent/ethos/blob/main/apps/web-api/src/middleware/dual-auth.ts#L132) (`SCOPE_MAP.missions`), [`missions.ts:16`](https://github.com/ethosagent/ethos/blob/main/apps/web-api/src/rpc/missions.ts#L16) (`requireAdminSession`), [`missions-via.ts:5`](https://github.com/ethosagent/ethos/blob/main/apps/web-api/src/rpc/missions-via.ts#L5) (`viaOf`), [`missions.ts:124`](https://github.com/ethosagent/ethos/blob/main/apps/mcp-server/src/tools/missions.ts#L124) (`callMissionTool`), [`missions-port.ts:164`](https://github.com/ethosagent/ethos/blob/main/apps/mcp-server/src/missions-port.ts#L164) (the port refuses resume and undo too) and [`missions.ts:61`](https://github.com/ethosagent/ethos/blob/main/apps/acp-server/src/missions.ts#L61) (`handleMissionsRpc`).
- **Explicitly not covered.** A holder of a bearer key with `missions:write` can still resume and undo (the phone remote needs both); the key id is the record, not a block. A pause or skip from MCP or ACP is recorded as actor `cli` (there is no MCP or ACP actor), so the timeline cannot tell it from the terminal. Over `ethos serve --team`, anyone with the mesh token reaches the ACP methods above.
- **Verify it yourself.** `apps/web-api/src/__tests__/routes/missions-bearer-scope.test.ts`, `missions-bearer-via.test.ts` and `missions-rpc.test.ts`, `apps/mcp-server/src/__tests__/missions-tools.test.ts` and `missions-port.test.ts`, and `apps/acp-server/src/__tests__/missions-rpc.test.ts`.
- **If you need more.** Issue keys with `missions:read` only unless a device must pause or resume.

### G-MSN-TAP — A chat card decides only for the channel's owner {#g-msn-tap}

- **Claim.** A tap on a mission card in a chat decides a question, pauses a mission or undoes an action only when the tapper is the platform's configured owner. An empty id is refused and the refusal is recorded (a refused undo tap has no question or mission to name, so it is not recorded).
- **Enforced at.** [`mission-wiring.ts:65`](https://github.com/ethosagent/ethos/blob/main/apps/ethos/src/lib/mission-wiring.ts#L65) (`createMissionTapHandler`), [`mission-wiring.ts:69`](https://github.com/ethosagent/ethos/blob/main/apps/ethos/src/lib/mission-wiring.ts#L69) (the `ownerTarget` comparison) and [`mission-wiring.ts:122`](https://github.com/ethosagent/ethos/blob/main/apps/ethos/src/lib/mission-wiring.ts#L122) (the `undo` case, reached only after that comparison).
- **Explicitly not covered.** Who the platform says the owner is; the platform's own account security applies.
- **Verify it yourself.** `apps/ethos/src/__tests__/mission-wiring.test.ts` and `mission-wiring-platforms.test.ts`.
- **If you need more.** Run mission cards in a private chat with the bot, not in a shared room.

### G-MSN-LEDGER — An external effect is recorded before it runs {#g-msn-ledger}

- **Claim.** An external effect writes an `intent` row before it runs and is settled after. An in-doubt row is reconciled by probing the target. Undo is for an owner only, and refuses an in-flight, unresolved or already-attempted row. A reversible record must carry its undo recipe.
- **Enforced at.** [`action-ledger.ts:193`](https://github.com/ethosagent/ethos/blob/main/extensions/mission-runner/src/act/action-ledger.ts#L193) (`record`), [`action-ledger.ts:294`](https://github.com/ethosagent/ethos/blob/main/extensions/mission-runner/src/act/action-ledger.ts#L294) (`#settle`), [`action-ledger.ts:479`](https://github.com/ethosagent/ethos/blob/main/extensions/mission-runner/src/act/action-ledger.ts#L479) (`reconcile`) and [`action-ledger.ts:490`](https://github.com/ethosagent/ethos/blob/main/extensions/mission-runner/src/act/action-ledger.ts#L490) (`undo`).
- **Explicitly not covered.** An effect that has no undo recipe is labelled irreversible, not undone. A late spend after an abandoned turn is a timeline row, not a block.
- **Verify it yourself.** `extensions/mission-runner/src/__tests__/action-ledger.test.ts`, `action-ledger-reconcile.test.ts`, `action-ledger-undo-attempted.test.ts` and `action-ledger-undo-codes.test.ts`.
- **If you need more.** Read the timeline's `in-doubt` rows before you resume a mission.

### G-MSN-BUDGET — Spend never passes a cap {#g-msn-budget}

- **Claim.** Counted holds plus committed spend never pass a mission's day, total or one-off cap, nor the global `missions.maxUsdPerDay`, even with two processes. With no global ceiling nothing above $0 is allowed, and the market only lowers a cap. A woken turn that reports no usage is settled at the amount reserved for it, with a `usage_unreported` note.
- **Enforced at.** [`budget.ts:191`](https://github.com/ethosagent/ethos/blob/main/extensions/mission-runner/src/act/budget.ts#L191) (`MissionBudget.reserve`), [`reservations.ts:69`](https://github.com/ethosagent/ethos/blob/main/extensions/mission-store/src/reservations.ts#L69) (`reserveBudgetRow`, one `BEGIN IMMEDIATE` transaction). The unreported-usage settlement is `atLeastReserved` in `packages/wiring/src/compose-missions-wake-drain.ts` (not a kernel path, so named and not linked).
- **Explicitly not covered.** The money figures are estimates the providers report. The market's inputs (done items, milestones, versions) are totals the model declares.
- **Verify it yourself.** `extensions/mission-store/src/__tests__/reservations.test.ts`, `extensions/mission-runner/src/__tests__/mission-reservations.test.ts`, `budget-market.test.ts` and `bridge-budget.test.ts`, and `packages/wiring/src/__tests__/compose-missions-wake-drain.test.ts` ("reported no usage").
- **If you need more.** Set `missions.maxUsdPerDay` and a per-mission `usd_per_day`, both low to start.

### G-MSN-WAKE — A wake is bounded, deduped and gated {#g-msn-wake}

- **Claim.** A wake runs only for an active mission at L1 or above with an event its charter lists. It reserves budget before it fires, is deduped on its event ref by one indexed lookup, and is bounded: at most 20 pending event wakes, self wakes at most 7 days ahead, one claim per mission per tick and two concurrent turns. Its turn goes through the grant gate.
- **Enforced at.** [`wake-queue.ts:222`](https://github.com/ethosagent/ethos/blob/main/extensions/mission-runner/src/act/wake-queue.ts#L222) (`enqueue`), [`wake-queue.ts:237`](https://github.com/ethosagent/ethos/blob/main/extensions/mission-runner/src/act/wake-queue.ts#L237) (the `findEventByRef` dedupe), [`wake-queue.ts:361`](https://github.com/ethosagent/ethos/blob/main/extensions/mission-runner/src/act/wake-queue.ts#L361) (`claim`) and [`wake-queue.ts:37`](https://github.com/ethosagent/ethos/blob/main/extensions/mission-runner/src/act/wake-queue.ts#L37) (`MAX_PENDING_EVENT_WAKES`). The two-turn cap is `MAX_CONCURRENT_WAKE_TURNS` in `packages/wiring/src/compose-missions-wake-drain.ts` (not a kernel path, so named and not linked).
- **Explicitly not covered.** A wake hold is freed at its time to live, not earlier. A turn that fails after it fires is warned about and not retried.
- **Verify it yourself.** `extensions/mission-runner/src/__tests__/mission-wakeups.test.ts` ("a replayed event ref ..."), `mission-self-wake-bounds.test.ts`, `extensions/mission-store/src/__tests__/event-lookup.test.ts`, and `packages/wiring/src/__tests__/compose-missions-wake-drain.test.ts` and `compose-missions-many.test.ts`.
- **If you need more.** List only the events a mission needs in its charter.

### G-MSN-HOOK — A mission webhook is signed, capped and never starts a turn {#g-msn-hook}

- **Claim.** A mission webhook is refused at config load without `hmac.secret`. It is processed only after the signature verifies, and a body over 1 MiB is answered 413 before that (a sender that goes past 2 MiB has its connection destroyed instead). It never starts a turn, and a replayed signed body enqueues once.
- **Enforced at.** [`webhooks.ts:227`](https://github.com/ethosagent/ethos/blob/main/packages/config/src/builders/webhooks.ts#L227) (the `hmac.secret` refusal), [`webhook-hmac.ts:24`](https://github.com/ethosagent/ethos/blob/main/apps/ethos/src/webhook-hmac.ts#L24) (`hmacValid`), [`webhook-body.ts:21`](https://github.com/ethosagent/ethos/blob/main/apps/ethos/src/webhook-body.ts#L21) (`readBody` with the cap), [`webhook-server.ts:510`](https://github.com/ethosagent/ethos/blob/main/apps/ethos/src/webhook-server.ts#L510) (the cap applied to a mission hook), [`webhook-mission.ts:74`](https://github.com/ethosagent/ethos/blob/main/apps/ethos/src/webhook-mission.ts#L74) (`routeMissionWebhook`) and [`webhook-mission.ts:96`](https://github.com/ethosagent/ethos/blob/main/apps/ethos/src/webhook-mission.ts#L96) (the body digest used as the event ref).
- **Explicitly not covered.** A sender who holds the HMAC secret can send any event the charter lists. The body is never given to the model; only `webhook <hook>: <event>` is, as quoted data. Other (non-mission) hooks are not body-capped here.
- **Verify it yourself.** `packages/config/src/__tests__/config-webhooks-mission.test.ts` and `apps/ethos/src/__tests__/webhook-mission-route.test.ts` and `webhook-body.test.ts`.
- **If you need more.** Rotate the secret on a schedule and put a size limit at your proxy as well.

### G-MSN-POSTURE — A mission at L1 or above acts only in a sandbox box {#g-msn-posture}

- **Claim.** A mission at L1 or above acts only when its file and shell tools run inside a sandbox box, not on the host and not unknown. It is checked at activate, resume, every tick and every call.
- **Enforced at.** [`posture.ts:46`](https://github.com/ethosagent/ethos/blob/main/extensions/mission-runner/src/act/posture.ts#L46) (`assertMissionPosture`), called from [`guard.ts:64`](https://github.com/ethosagent/ethos/blob/main/extensions/mission-runner/src/act/guard.ts#L64) (`MissionActGuard.check`). The tools count as in the box only when the `goals` workload is in `execution.sandbox.workloads`: otherwise `createWorkloadRoutedBackend` sends a `goal:<id>` command to the personality's normal backend, which can be the host, so `createMissionPosturePorts` (`packages/wiring/src/mission-act-wiring.ts`, `workloads`) answers false and the mission is refused `posture_local`. Pinned by `mission-act-wiring.test.ts` ("goals missing from the workloads").
- **Explicitly not covered.** **Box egress.** The posture checks that tools run in a box, not that the box has no network. No port reports a box's egress before the box is open, so a box with open egress can send out what the mission read from the repo; this is why G-MSN-GRANT refuses the owner's private reads. Box egress of non-docker providers has not been reviewed. **`process_*` tools.** They are not box-scoped: they read the dataDir-wide HOST process registry, so a mission goal never gets them (refused `host_process`), whatever the posture says.
- **Verify it yourself.** `extensions/mission-runner/src/__tests__/mission-posture.test.ts` and `mission-act-guard.test.ts` ("posture_unchecked").
- **If you need more.** Use a sandbox provider with no network, and keep credentials out of the box.

### G-MSN-NET — Mission fetches go through the safe fetch {#g-msn-net}

- **Claim.** A mission's host-side fetches go through SafeFetch. Only an exact `host:port` named in `grant.network.allow` exempts a loopback target, and each exemption and each refusal is audited.
- **Enforced at.** [`network.ts:232`](https://github.com/ethosagent/ethos/blob/main/extensions/mission-runner/src/act/network.ts#L232) (`missionFetch`) and [`network.ts:368`](https://github.com/ethosagent/ethos/blob/main/extensions/mission-runner/src/act/network.ts#L368) (`bindMissionFetch`).
- **Explicitly not covered.** Network access from inside the box (see G-MSN-POSTURE).
- **Verify it yourself.** `extensions/mission-runner/src/__tests__/mission-network-allow.test.ts` and `mission-network-coalesce.test.ts`.
- **If you need more.** Leave `grant.network.allow` empty unless a mission must reach a local service.

### G-MSN-BREAKER — A tripped class stays paused until the owner resumes it {#g-msn-breaker}

- **Claim.** An action class tripped by the circuit breaker is refused `class_paused_by_breaker` until an owner resumes it.
- **Enforced at.** [`circuit-breaker.ts:210`](https://github.com/ethosagent/ethos/blob/main/extensions/mission-runner/src/act/circuit-breaker.ts#L210) (`isClassPaused`) and [`grant-gate.ts:290`](https://github.com/ethosagent/ethos/blob/main/extensions/mission-runner/src/act/grant-gate.ts#L290) (the refusal in `decideMissionCall`).
- **Explicitly not covered.** A woken turn has no single class, so a paused class holds every wake of that mission.
- **Verify it yourself.** `extensions/mission-runner/src/__tests__/circuit-breaker.test.ts` and `circuit-breaker-resume.test.ts`.
- **If you need more.** Read the `breaker` rows on the timeline before you resume a class.

### G-MSN-ACP — A coding agent working for a mission passes the same gate {#g-msn-acp}

- **Claim.** A coding agent working for a mission passes the same grant decision on every permission request it raises over ACP, after the personality's deny rules.
- **Enforced at.** [`acp-gate.ts:76`](https://github.com/ethosagent/ethos/blob/main/extensions/mission-runner/src/act/acp-gate.ts#L76) (`createMissionAcpGate`, over `decideMissionCall`).
- **Explicitly not covered.** What the coding agent does with files in the box that it was already allowed to read.
- **Verify it yourself.** `extensions/mission-runner/src/__tests__/mission-acp-gate.test.ts` and `extensions/execution-coding-agents/src/__tests__/runner-mission.test.ts`.
- **If you need more.** Register only the coding agents you trust for a mission's repo.

### G-MSN-GITREPO — The box has no path to the mission repo {#g-msn-gitrepo}

- **Claim.** A mission's sandbox box never names, mounts or reaches the mission's git remote. Every `git` call that touches the granted remote or its staging repo runs on the host; the box runs only the worktree's own git, in `/workspace/repo`. A branch leaves the box as a base64 git bundle over the sandbox exec's stdout, is capped at 64 MB (`bundle_too_large`), is fetched on the host with `transfer.fsckObjects`, and is pushed only if its tip equals the sha the action ledger recorded (`bundle_mismatch`). The push is create-only (`--force-with-lease=refs/heads/<branch>:`, an empty expected value). The repo's history reaches a native mission goal's box (`goal:<id>`) the same way: a host bundle of the remote's `main` fed on stdin, or `git init` when the remote is empty; a seed that fails is `mission_seed_failed` and the turn does not run.
- **Enforced at.** `createMissionGitExec` in `mission-host-git.ts` (`where: 'remote'` goes to the host, never the box; the file is the enforcement point of G-MSN-GITHOST, so it is named here and not linked), [`git.ts:228`](https://github.com/ethosagent/ethos/blob/main/extensions/tools-missions/src/git.ts#L228) (`git_push` moves the branch through `bundleOf`), [`mission-git-transfer.ts:48`](https://github.com/ethosagent/ethos/blob/main/packages/wiring/src/mission-git-transfer.ts#L48) (`createBundleTransfer`; `seedGoalWorkspace` is in the same file). Pinned by `mission-host-git.test.ts` ("sends where:remote to the host and never to the box"), `git-push.test.ts` ("no in-box (worktree) argv names the remote path", "pushes create-only", "bundle_mismatch / bundle_too_large"), `mission-git-host-e2e.test.ts` (a real bare repo behind a fake box: "the box is never given the remote path", "bundle_mismatch") and `mission-seed.test.ts`.
- **Explicitly not covered.** What the box does with the repo's content it was seeded with: the clone of `main` is readable by the agent, and the agent's own commits can hold anything. Content on the staging repo is never garbage-collected. A box that cannot take stdin cannot be seeded (the goal does not run). `git_merge` and the merge undo move a ref with `update-ref` on the host; the undo's rewind does not fire the repo's hook.
- **Verify it yourself.** `pnpm vitest run packages/wiring/src/__tests__/mission-git-host-e2e.test.ts packages/wiring/src/__tests__/mission-seed.test.ts extensions/tools-missions/src/__tests__/git-push.test.ts`.
- **If you need more.** Give the repo's own CI no credentials the agent could use, and keep the granted remote a local bare repo you can inspect.

### G-MSN-GITHOST — The host runs only an allow-listed git, against the granted remote and the staging repo {#g-msn-githost}

- **Claim.** The host git a mission uses is spawned from a binary resolved at compose time on a fixed `PATH`, with no shell, argv unchanged, and an environment of exactly `PATH`, `HOME`, `GIT_CONFIG_NOSYSTEM=1`, `GIT_CONFIG_GLOBAL=/dev/null` and `GIT_TERMINAL_PROMPT=0`. Every call starts `--git-dir <dir>` where `<dir>` is the mission's granted remote (`charter.grant.git.remote`) or its staging repo, and an empty mission id, a mission with no grant or any other directory is refused without a spawn. The only subcommands are `rev-parse --verify`, `symbolic-ref --short HEAD`, `merge-base --is-ancestor`, `for-each-ref`, `notes --ref=ci show`, `update-ref` (a branch ref with a compare value, `--create-reflog -m <note>`, `-d`), `bundle create` (into the mission's state directory) on the remote; and `init --bare`, a `-c transfer.fsckObjects=true fetch` of a bundle in the state directory, `rev-parse --verify refs/incoming/<branch>` and the create-only `push` to the granted remote on the staging repo. `config`, `gc`, `hook`, `notes add`, any other `-c` and `core.hooksPath` are refused.
- **Enforced at.** [`mission-host-git.ts:166`](https://github.com/ethosagent/ethos/blob/main/packages/wiring/src/mission-host-git.ts#L166) (`createHostGitExec`), with the grammars in [`remoteAllowed`](https://github.com/ethosagent/ethos/blob/main/packages/wiring/src/mission-host-git.ts#L71) and [`stagingAllowed`](https://github.com/ethosagent/ethos/blob/main/packages/wiring/src/mission-host-git.ts#L126). Pinned by `mission-host-git.test.ts` ("spawns the resolved git ... five keys", "allows exactly the mission-git subcommands", "refuses everything else without spawning").
- **Explicitly not covered.** The remote repo's own hooks: a `post-receive` hook runs on the host with this environment when a push lands. The allow-list does not inspect what it does, and the git binary's own bugs are the host's. The remote's own `config` is honoured (`--git-dir` reads it), so a remote that someone else can write is not safe to grant.
- **Verify it yourself.** `pnpm vitest run packages/wiring/src/__tests__/mission-host-git.test.ts`.
- **If you need more.** Grant a bare repo only the owner can write, and put the CI the hook runs in a container.

### G-MSN-CI — A merge needs a green CI note that the box cannot write {#g-msn-ci}

- **Claim.** `git_merge` fast-forwards the default branch only when the commit has a `refs/notes/ci` note that reads exactly `green` (`red`, `pending`, anything else and no note refuse it `ci_not_green`). The note is read on the host for the mission's own id, from a repo the box cannot reach (G-MSN-GITREPO), so an agent cannot write its own CI result. An empty mission id answers no CI.
- **Enforced at.** [`git-merge-probe.ts:66`](https://github.com/ethosagent/ethos/blob/main/extensions/tools-missions/src/git-merge-probe.ts#L66) (`createGitNotesCi`) over `createMissionGitExec` (see G-MSN-GITREPO and G-MSN-GITHOST). Pinned by `git-merge-probe.test.ts` ("reads the note on the host for the REAL mission id") and `mission-git-host-e2e.test.ts` ("git_merge lands only after CI is green").
- **Explicitly not covered.** **The hook runs agent-influenced code on the host.** The repo's `post-receive` hook builds and tests the commits the agent pushed, with host privileges and no sandbox; whoever installs the hook must containerize it, or the agent's commits can write any note. The merge is a plain `update-ref`, so no hook (and no CI) runs for the merge itself.
- **Verify it yourself.** `pnpm vitest run extensions/tools-missions/src/__tests__/git-merge-probe.test.ts packages/wiring/src/__tests__/mission-git-host-e2e.test.ts`.
- **If you need more.** Run the CI hook in a container with no network and no credentials, and have it write the note from outside the repo's push path.

### G-MSN-EXEC — A mission goal's shell runs only where it is shown to be in the box {#g-msn-exec}

- **Claim.** A native mission goal turn runs `shared`, which removes the shell tools. They come back (`terminal`, `run_code`, `run_tests`, `lint`, and nothing else) only when all of these hold: the goal's origin is `mission:<id>` and its engine is the native loop; the turn personality's execution posture is a sandbox and `goals` is a sandbox workload (`containedInSandbox`); the turn is a `goal:<id>:attempt-<n>` session with `skipMemoryPrefetch` and no incognito lineage. The grant gate then asks the same question again at each call and refuses `exec_not_contained` if the answer is no. The `process_*` tools never come back: they read and stop processes on the HOST registry and are refused `host_process`. Memory, session history and the host file tools stay refused (G-MSN-GRANT).
- **Enforced at.** `admitsMissionContainedExec` with `withSharedAudienceExclusions` in `packages/core/src/agent-loop/audience.ts`, called once from `setupTurn` (`stages/turn-setup.ts`); both files are the enforcement points of G-MEM, so they are named here and not linked. The only setter of the flag is [`mission-act-binding.ts:212`](https://github.com/ethosagent/ethos/blob/main/packages/wiring/src/mission-act-binding.ts#L212) (`MissionActBinding.attempt`). The per-call backstop is [`grant-gate.ts:373`](https://github.com/ethosagent/ethos/blob/main/extensions/mission-runner/src/act/grant-gate.ts#L373) (`exec_not_contained`), because a tool with no routed backend falls back to `bash -c` on the host. Decision record: [ADR 0015](https://github.com/ethosagent/ethos/blob/main/docs/decisions/0015-mission-contained-exec-readmit.md).
- **Explicitly not covered.** What the shell does inside the box: box egress and any secret the box proxies are not checked, so a box with open egress can send out what the agent read. The shell classifier is a regex tripwire, not a boundary; the box is the boundary. A plain (non-mission) binding on an untainted run is not governed by this row.
- **Verify it yourself.** `pnpm vitest run packages/core/src/__tests__/mission-exec-readmit.test.ts packages/wiring/src/__tests__/mission-exec-census.test.ts packages/wiring/src/__tests__/mission-act-ethos-coder.test.ts extensions/mission-runner/src/__tests__/mission-grant-gate.test.ts`.
- **If you need more.** Run missions on a sandbox provider with no network and no credentials, or set `coding_agent: claude`, which runs in its own box.

## Trade-offs

A separate page keeps the register page inside the docs size limit, at the cost of one more click to reach a mission row. The rows count toward the same closed list, and `scripts/check-architecture.mjs` reads both files, so a row here needs an anchor in `.architecture-state.yaml` exactly as a row there does.

## See also

- [What does Ethos guarantee?](../security-boundary.md#register)
- [Gaps, disclosed](beyond-the-register.md#gaps)
- [Why does a mission act on its own?](../../using/explanation/missions.md)
