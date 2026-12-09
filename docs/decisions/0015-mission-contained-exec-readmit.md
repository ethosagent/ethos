# ADR 0015 — A native mission goal gets its shell back, only inside the box

## Status

Accepted, 2026-12-07, after an Opus review of the design. It adds no law and edits no existing one. The register row [G-MSN-EXEC](../content/security/security-boundary/mission-guarantees-repo.md#g-msn-exec) publishes the guarantee. It lands as one change: a partial landing is unsafe, so the core flag, the single setter, the per-call gate backstop and the `process_*` refusal ship together.

## Context

A mission goal runs with the room audience `shared` (`goalRoomAudience`), because its origin `mission:<id>` is not a private chat. A shared turn excludes `terminal`, `run_code`, `run_tests`, `lint` and the process tools (`SHARED_AUDIENCE_EXCLUDED_TOOLS`, `packages/core/src/agent-loop/audience.ts`), because a shell on the host bypasses Storage and the file boundary. That left the built-in coder (`workspace.coding_agent: ethos`) with no way to run anything: the shell it needs is exactly the one a mission routes into its sandbox box (G-MSN-POSTURE).

Two facts shape the rules below.

- **The shell is only safe in the box.** `terminal`, `makeCommandTool` (`run_tests`, `lint`) and `process_start` fall back to `bash -c` on the host when no execution backend routes the call. The box is a property of the posture, not of the tool.
- **The process tools were misclassified.** `process_list`, `process_logs`, `process_stop`, `process_wait`, `process_watch` and `process_start` act on the dataDir-wide HOST process registry (`extensions/tools-process/src/index.ts`). `tool-meta.ts` had them as `none` ("box-routed"), which was wrong.

Three mechanisms were weighed. A new audience kind would have touched the frozen `TurnAudience` contract. Dropping the exclusion for every mission turn would trust the origin alone. A typed readmit, following the incognito read readmit (`readmitReadTools`), adds one `RunOptions` field in core and no frozen-schema change. It was chosen.

## Decision

1. **Readmit four tools, never `process_*`.** `MISSION_CONTAINED_EXEC_TOOLS` is `terminal`, `run_code`, `run_tests` and `lint`, each also in `SHARED_AUDIENCE_EXCLUDED_TOOLS`. `withSharedAudienceExclusions(…, readmitContainedExec)` skips only those. Memory, session history, team memory and the process tools stay excluded.
2. **Core admits on all of five conditions.** `RunOptions.readmitContainedExec: 'mission-goal'` is honoured only by `admitsMissionContainedExec` (`audience.ts`, called once from `setupTurn`): the flag, a `'shared'` audience, no incognito lineage (request, stamp or ancestor), `skipMemoryPrefetch === true`, and a session key matching `^goal:[^:]+:(?:attempt-\d+|plan)$`, so a `:sub:` or `:job:` child, `plan-evil` and `planX` never match. The planning turn (`goal:<id>:plan`) was added on 2026-12-08 with exactly the same proofs: a live mission goal failed with "Planning produced no plan" because its read-only plan turn could not look at the box and the host file tools are refused. `createGoalPlan` (`goal-attempt.ts`) gives a boxed plan turn `terminal` only if the personality lists it.
3. **One setter.** `MissionActBinding.attempt` and `MissionActBinding.wrapPlan`, both through `nativeTurn` (`packages/wiring/src/mission-act-binding.ts`), pass `containedExec: true` to the native runner only after `runnerFor` proved the goal's own origin is `mission:<the backlog item's mission id>` (`createMissionActRuntime`, pinned by `mission-act-e2e.test.ts` (a2)) and the engine is native, and only if `contained(personalityId, sessionKey)` is true. Production wires `contained` to `containedInSandbox` over the personality's execution posture and the `goals` workload (`composeLoopMissions`). `createGoalAttempt` and `createGoalPlan` forward `readmitContainedExec` only for `containedExec === true` on a mission origin (`readmitFor`). `build-agent-loop.ts` never sets it.
4. **A per-call backstop.** The mission grant gate refuses `terminal`, `run_code`, `run_tests` and `lint` with `exec_not_contained` unless `contained` holds at that call (`createMissionGrantGate`, `extensions/mission-runner/src/act/grant-gate.ts`). `MissionGrantGateDeps.contained` is required, and the binding answers false until it is bound.
5. **`process_*` are refused `host_process` for a mission** (`STATIC_TOOL_META`, `act/tool-meta.ts`), not classified as box-routed.

## Compliance today

- `packages/core/src/__tests__/mission-exec-readmit.test.ts` pins the tool set, the five conditions and the real-turn behaviour; `shared-audience.test.ts` pins that a plain shared turn and a flagless goal turn still exclude all four.
- `packages/wiring/src/__tests__/mission-plan-guard.test.ts` pins that a plan turn's commit, dirty file or new file is undone with one event, that a clean plan turn writes none, that an owner's pre-existing untracked file survives, and that a non-boxed turn drops a caller's `containedExec`.
- `packages/wiring/src/__tests__/goal-plan-mission.test.ts` pins the plan turn: readmitted only when boxed, `terminal` offered, no host file tool, the repo path told; a non-mission plan turn is unchanged.
- `packages/wiring/src/__tests__/mission-exec-census.test.ts` pins the setter census (one `containedExec: true`, the flag only in core and `goal-attempt.ts`, none in `build-agent-loop.ts`) and that the gate's list equals core's.
- `extensions/mission-runner/src/__tests__/mission-grant-gate.test.ts` pins `exec_not_contained` and `host_process`; `packages/wiring/src/__tests__/mission-act-ethos-coder.test.ts` pins a real goal turn both ways.

## Limitations

- **The box is the boundary, not the classifier.** `terminalEffect` is a regex tripwire. A shell in the box can still reach whatever the box's egress allows and use any secret the box holds.
- **The planning turn runs before the baseline, so its changes are undone.** `goal:<id>:plan` runs contained exec in the box repo before the verifier's `captureBaseline`; without a guard a `git commit` or an edit there would become the baseline. `nativeTurn` records the repo (HEAD, branch, tracked content, untracked paths) after seeding and, after the turn, resets to it (`git reset --hard <sha>`, then removes only untracked paths that did not exist before, never `git clean -fdx`, so a mounted owner folder keeps its own untracked files) and writes one `fyi` event "planning changed the code; the change was undone"; if the repo cannot be read or reset the turn fails closed (`mission_plan_unreadable`, `mission_plan_undo_failed`). Enforcer: `createPlanRepoGuard` (`packages/wiring/src/mission-plan-guard.ts`), called from `nativeTurn`; pinned by `packages/wiring/src/__tests__/mission-plan-guard.test.ts`. Not covered: a gitignored file the plan creates, an edit to a file that was already modified or untracked before planning, and uncommitted tracked edits that existed before planning when planning did change something (they are reset with it).
- **`contained` reads the posture, not a live box.** A provider that is routed but down reads as contained here; the sandbox backend itself refuses the call and never falls back to the host.
- **A gate built without the binding** answers `contained` itself. `createMissionGrantGate` requires the dependency, and the binding is the only production caller.

## What would make this decision wrong

A second place that sets `containedExec` or `readmitContainedExec`, a mission turn whose shell reaches a host backend while `contained` is true, or a process tool that a mission can call.

## Trade-offs

A typed readmit costs one `RunOptions` field and a census test, and keeps `TurnAudience` frozen. It is narrower than "mission turns may use a shell", at the price of four checks that must all stay in step. The per-call backstop duplicates the posture check the binding already made, on purpose: the attempt-time answer can be stale by the time a tool runs.
