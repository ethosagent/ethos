# @ethosagent/mission-store

STRICT SQLite store (`~/.ethos/missions.db`) for missions: versions, milestones, backlog, the action ledger, the audit trail, wake-ups, budget reservations and reports.

`SQLiteMissionStore` implements the `MissionStore` port from `@ethosagent/types`. It is raw row access; the single-owner rules (state, audit, actions) live in the mission runner above it. `mission_events` refuses UPDATE and DELETE by trigger, a locked version spec refuses change by trigger, and `synchronous = FULL` (`.claude/rules/sqlite-durability.md`, pinned by `mission-store-durability.test.ts`). Raw `node:fs` is only the mkdir of the database parent directory (`.claude/rules/fs-carveouts-sqlite.md`).

```
pnpm vitest run extensions/mission-store
```
