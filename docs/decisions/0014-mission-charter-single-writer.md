# ADR 0014 — The mission charter has one writer

## Status

Accepted, 2026-12-07, by the owner. It adds no law and edits no existing one: ARCHITECTURE.md Law 7 keeps its text, as it did for the world writers in [ADR 0012](0012-world-graph-contract.md). The register row [G-MSN-CHARTER](../content/security/security-boundary/mission-guarantees.md#g-msn-charter) publishes the guarantee.

## Context

A mission keeps its charter at `<dataDir>/missions/<id>/charter.yaml`. `<dataDir>` is `~/.ethos` in production. The charter holds the mission's grant, level, mode, spend caps and owner-only fields, so a write to it widens or narrows what a mission may do. That needs one governed writer, the way initiative YAML has one under [ADR 0011](0011-initiative-config-direct-save.md).

The plan (`plan/phases/missions.md`, "Open decisions (maintainer only)", item 1) proposed a second Law 7 sentence beside the initiative one. The owner chose to record the rule here and leave Law 7 as it is. Three differences between the plan and the built code shape the rules below.

- **No "after the owner's yes" save.** Initiative YAML is saved after a chat yes. The charter writer is gated by the actor's identity instead. Chat (`mission_define`) and MCP save as non-owners and may create a draft that grants nothing, or narrow a charter. Widening, owner-only fields, reassign and activation need an owner actor, and widening an existing mission also needs `confirmWiden`.
- **A different turn boundary.** Initiative YAML sits in a personality directory and is protected by the personality-definition write floor. The charter is not in a personality directory. The state-dir deny list protects it, and that list blocks reads as well as writes.
- **Detection, not prevention, for terminal writes.** A turn's `terminal` tool is not mediated by Storage, so it can still change the file. The built defence catches the change instead of blocking it (rule 4 and Limitations).

Symbols are cited rather than line numbers, because lines move.

## Decision

Eight rules. Each names what enforces it.

1. **One writer, through Storage.** `MissionCharterService` (`extensions/mission-runner/src/charter-service.ts`) is the only code that writes the charter file. Its writes are `storage.mkdir` and `storage.writeAtomic` in `saveLocked`, and the rollback `writeAtomic` in `restoreIfOurs`. The path is built in `path()`. `packages/wiring/src/mission-surface.ts` only reads the file. *Test:* `extensions/mission-runner/src/__tests__/single-owner.test.ts`, "only MissionCharterService writes missions/<id>/charter.yaml". It scans every non-test source under `extensions`, `packages` and `apps` for one that names the charter file and carries a file-write verb. A fixture test in the same file ("the scan flags a second writer") proves the scan trips on a second writer. The row-level writes are pinned separately: "applyCharter is mentioned only by the machine and the charter service".
2. **The service holds compose-time Storage, never a turn's.** It is built in `composeMissions` (`packages/wiring/src/compose-missions.ts`, `new MissionCharterService({ storage, ... })`), and that storage is `wiringCtx.storage` from `packages/wiring/src/build-agent-loop.ts`. *Enforcer:* Law 3 (wiring is the composition root), archcheck `l3-wiring-composes`.
3. **A turn cannot read or write charters through Storage.** `'missions'` and `missions.db*` are in `STATE_DIR_DENY_ENTRIES` (`packages/storage-fs/src/sensitive-paths.ts`). *Test:* `packages/storage-fs/src/__tests__/state-dir-deny.test.ts`, "missions.db, its WAL file and a charter are denied to turns".
4. **A write from outside the service is detected and pauses the mission.** `MissionCharterService.revalidate` compares the file's SHA-256 with the row's `charterSha256` and pauses the mission with `charter_changed_outside_service`. `MissionCharterService.load` returns `null` for a file whose SHA-256 does not match, so a tampered file names no delivery channel and grants nothing. The pause holds until the owner re-saves through `save`. *Tests:* `extensions/mission-runner/src/__tests__/charter-review-fixes.test.ts`, "a hand edit that widens pauses with charter_changed_outside_service and an event" and "the owner re-saving resolves it; chat cannot save over an outside edit"; `extensions/mission-runner/src/__tests__/reporter-paused.test.ts`, "a tampered charter".
5. **Only an owner actor may widen or change owner-only fields.** Owner actors are `owner:<platform>:<id>`, `web:admin` and `cli` (`isOwnerActor`, `extensions/mission-runner/src/actor.ts`). In `saveLocked`, a non-owner save is refused with `widening_requires_owner` (via `describeWidening`) or `owner_required` (via `changedOwnerOnlyFields`, both in `extensions/mission-runner/src/charter.ts`). *Tests:* `charter-widening-owner.test.ts` and `charter-review-fixes.test.ts` in the same `__tests__` folder. The register row G-MSN-OWNER already publishes this rule.
6. **Widening an existing mission needs an explicit confirm.** A save without `confirmWiden` is refused with `widening_needs_confirmation` and returns the diff. A new draft needs no confirm, because it does not tick until the owner activates it. *Test:* `extensions/mission-runner/src/__tests__/charter-widen-confirm.test.ts`.
7. **Chat and MCP create drafts only.** `mission_define` (`createMissionDefineTool`, `extensions/tools-missions/src/define.ts`) saves as the non-owner `mission:chat-<platform>` (`chatActorFor`, `packages/wiring/src/compose-loop-missions.ts`), or not at all in a shared room. It has no way to set `confirmWiden`, `confirmReassign` or `expectedCharterSha256`. The MCP `createDraft` saves as `system` (`apps/mcp-server/src/missions-port.ts`). *Tests:* `extensions/tools-missions/src/__tests__/mission-define.test.ts`, `packages/wiring/src/__tests__/mission-chat-actor.test.ts`, `apps/mcp-server/src/__tests__/missions-tools.test.ts`.
8. **Concurrent saves cannot overwrite a newer charter.** `MissionCharterService.withLock` orders saves per mission id in process. `composeMissions` runs every `save` under the cross-process `missions.write.lock` (`withWriteLock`, with `tryAcquireMissionWriteLock` in `packages/wiring/src/mission-write-lock.ts`). The file is compare-and-set on its SHA-256, and the row through `MissionCharterPort.applyCharter`. A non-owner save of an existing mission must carry `expectedCharterSha256` (`expected_sha_required`). *Test:* `extensions/mission-runner/src/__tests__/charter-cas.test.ts`; the busy-lock behaviour is pinned by "a busy lock names the holder" in `packages/wiring/src/__tests__/compose-missions.test.ts`.

## Compliance today

- The only raw `node:fs` in mission code is `extensions/mission-store/src/index.ts` (`mkdirSync` for the database directory). That is the existing database-driver carve-out, allowlisted in `apps/ethos/src/__tests__/no-raw-fs.test.ts` and described in `.claude/rules/fs-carveouts-sqlite.md`.
- The mission packages sit in the existing `extensions` layer. No layer, no §V change and no frozen-schema change is needed.

## Limitations

- **Terminal writes are detected, not prevented.** A turn's `terminal` or another process tool, or a hand edit, can change `charter.yaml`, because those tools are not mediated by Storage. Rule 4 catches the change at the next `revalidate` (the tick runs it for each active mission) or `load`, pauses the mission with `charter_changed_outside_service`, and grants nothing from the edited file. Until that check runs, the edited file is on disk. Preventing the write would need a terminal guard on `missions/`, which this ADR does not add.
- **The write lock is advisory and covers one machine.** `missions.write.lock` stops two Ethos processes on one data directory from saving at once. It does not stop a process that ignores it, which is why rule 4 and the SHA-256 compare-and-set in rule 8 exist.
- **The scan in rule 1 is textual.** It finds a source that names the `'charter.yaml'` literal or a `missions/<id>/charter.yaml` path and carries a write verb. A writer that builds the path from pieces the pattern does not match would pass it. Rule 3 and rule 4 still apply to that writer's turn and to its result.

## What would make this decision wrong

A second module that writes `missions/<id>/charter.yaml`, a charter field that an actor without an owner id can widen, or a path for a turn's Storage to reach `missions/`.

## Trade-offs

Recording the rule in an ADR, with a register row, costs no ARCHITECTURE.md prose and needs no §VI amendment, and the test and the row carry the enforcement. Amending Law 7 would put the charter writer in the constitution, but the world writers would stay unlisted and the list would look partial.
