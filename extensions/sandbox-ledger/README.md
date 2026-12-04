# @ethosagent/sandbox-ledger

## Purpose

SQLite ledger for cloud sandbox workspaces (`sandboxes.db`, plan 08): one row per workspace key with its provider box id, lifecycle state, snapshot and holder lease, plus running intervals (for cost), lifecycle events and git seed snapshots. It stores; it never calls a provider.

## Public surface

Exported from `src/index.ts` (single `.` entry in `package.json` `exports`).

| Export | Kind | One line |
|---|---|---|
| `SQLiteSandboxLedger` | class | `SandboxLedgerPort` over STRICT SQLite tables: rows, `claim`/`heartbeat` lease, CAS `transition`, intervals, events, seed snapshots, retention. |
| `SANDBOX_LEDGER_SCHEMA`, `SANDBOX_LEDGER_VERSION` | consts | The version 1 schema and its `user_version`. |

## Seam

Implements `SandboxLedgerPort`, declared by its one consumer in `@ethosagent/execution-sandbox` (`src/ledger-port.ts`). The lifecycle manager there is the only writer (plan 08 S4). Archcheck layer: `extensions`. Opens its file through `@ethosagent/sqlite`; the caller creates the parent directory, so this package imports no `node:fs`. Wiring opens `<dataDir>/sandboxes.db` after `Storage.mkdir(dataDir)` (`composeSandbox`, packages/wiring/src/compose-sandbox.ts) and closes it in `SandboxRuntime.dispose`, after the routing has hibernated the boxes.

- Lease fencing: `claim` is one conditional `UPDATE … RETURNING` (`src/__tests__/claim.test.ts`).
- Contract parity with the in-memory ledger: both run `ledgerPortSuite` (`src/__tests__/ledger.test.ts`).
- Durability: `synchronous = FULL`, pinned by `src/__tests__/durability.test.ts` and listed in `.claude/rules/sqlite-durability.md`.
- Every table is STRICT, `user_version` is 1 and a newer file is refused (`src/__tests__/migrations.test.ts`).
- Intervals never overlap: a partial unique index allows one open interval per key (`src/__tests__/intervals.test.ts`).

## Testing

```
pnpm vitest run extensions/sandbox-ledger
```
