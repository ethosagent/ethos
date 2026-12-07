// Shared fakes for the tools-missions tests. tools-missions may not import mission-runner
// (ARCHITECTURE.md layers), so the ledger is a structural fake; the real ledger's run/undo contract
// is pinned by mission-runner's action-ledger.test.ts.
import type { ToolContext } from '@ethosagent/types';
import type { PrLedgerPort, PrOpenRecordInput } from '../pr';

export const ctx = (): ToolContext => ({
  sessionId: 'sess1',
  sessionKey: 'goal:g1:1',
  platform: 'test',
  workingDir: '/work',
  currentTurn: 0,
  messageCount: 0,
  abortSignal: new AbortController().signal,
  emit: () => undefined,
  resultBudgetChars: 80_000,
});

export interface Row {
  input: PrOpenRecordInput;
  state: 'intent' | 'done' | 'failed';
  result?: unknown;
}

/** One row per key; a repeat key is `skip`; the row is an `intent` while the effect runs. */
export function fakePrLedger() {
  const rows = new Map<string, Row>();
  const stateAt: Array<Row['state']> = [];
  let current: Row | null = null;
  const ledger: PrLedgerPort = {
    async run(input, effect) {
      const key = input.idempotencyKey;
      if (rows.has(key)) return { status: 'skip', action: { id: key } };
      const row: Row = { input, state: 'intent' };
      rows.set(key, row);
      current = row;
      const out = await effect();
      current = null;
      stateAt.push(row.state);
      row.state = out.state ?? 'done';
      if (out.result !== undefined) row.result = out.result;
      return { status: 'ran', action: { id: key } };
    },
  };
  return { ledger, rows, stateAt, stateNow: () => current?.state ?? null };
}

export interface GhCall {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: unknown;
}

/** A fake `fetch`: records each call and answers with `answer(call)`. */
export function fakeGithub(answer: (c: GhCall) => Response | Promise<Response>) {
  const calls: GhCall[] = [];
  const fetchImpl = (async (url: string | URL | Request, init?: RequestInit) => {
    const headers: Record<string, string> = {};
    new Headers(init?.headers).forEach((v, k) => {
      headers[k] = v;
    });
    const call: GhCall = {
      url: String(url),
      method: init?.method ?? 'GET',
      headers,
      body: typeof init?.body === 'string' ? JSON.parse(init.body) : undefined,
    };
    calls.push(call);
    return answer(call);
  }) as typeof fetch;
  return { calls, net: { fetchImpl, resolveHost: async () => ['140.82.112.3'] } };
}

export const json = (status: number, body: unknown): Response =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });

/** Words the status copy never shows on a default screen (extensions/mission-runner mission-status-copy.test.ts). */
export const BANNED = [
  'YOLO',
  'L0',
  'L1',
  'L2',
  'L3',
  'L4',
  'Think',
  'Act',
  'Tell',
  'grant',
  'ledger',
  'charter',
];
