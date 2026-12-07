// Shared fake for the Task 3.1 tests. tools-missions may not import mission-runner (ARCHITECTURE.md
// layers), so the ledger is a structural fake; the real ledger's run/undo contract is pinned by
// mission-runner's action-ledger.test.ts.
import type { MergeLedgerPort, MergeRecordInput } from '../merge';

export interface MergeRow {
  input: MergeRecordInput;
  state: 'intent' | 'done' | 'failed';
  result?: unknown;
}

/** One row per key; a repeat key is `skip`; the row is an `intent` while the effect runs. */
export function fakeMergeLedger() {
  const rows = new Map<string, MergeRow>();
  let current: MergeRow | null = null;
  const ledger: MergeLedgerPort = {
    async run(input, effect) {
      const key = input.idempotencyKey;
      if (rows.has(key)) return { status: 'skip', action: { id: key } };
      const row: MergeRow = { input, state: 'intent' };
      rows.set(key, row);
      current = row;
      const out = await effect();
      current = null;
      row.state = out.state ?? 'done';
      if (out.result !== undefined) row.result = out.result;
      return { status: 'ran', action: { id: key } };
    },
  };
  return { ledger, rows, stateNow: () => current?.state ?? null };
}
