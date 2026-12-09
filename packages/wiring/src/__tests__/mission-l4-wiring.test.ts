// Task 5.2 wiring: `buildActParts` binds the L4 tool parts that `tools-missions` exports. The real
// `MissionActionLedger` (undo, reconcile) runs the real repo/service ports; only the network
// (`safeFetch`, mocked below) and the service provider (`UNBOUND_SERVICES`, the production binding)
// are at the edge.
import { safeFetch } from '@ethosagent/safety-network';
import type { Constitution, MissionCharter } from '@ethosagent/types';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  DAY,
  input,
  LEASE,
  ledgerSetup,
} from '../../../../extensions/mission-runner/src/__tests__/ledger-fixtures';
import { createMissionStateMachine } from '../../../../extensions/mission-runner/src/state-machine';
import {
  createMissionLedgerView,
  createMissionStoreView,
} from '../../../../extensions/mission-runner/src/store-view';
import { buildActParts } from '../compose-missions-act';
import { createMarketProgress } from '../compose-missions-market';

vi.mock('@ethosagent/safety-network', async (orig) => ({
  ...(await orig<typeof import('@ethosagent/safety-network')>()),
  safeFetch: vi.fn(),
}));

const fetchMock = vi.mocked(safeFetch);
const answer = (status: number) =>
  ({ ok: true, response: new Response('{}', { status }) }) as never;

function parts() {
  const r = ledgerSetup();
  const { machine } = createMissionStateMachine({ store: r.store, audit: r.audit });
  machine.transition('m1', { state: 'active', expectedCharterSha256: 'a'.repeat(64) }, 'web:admin');
  const act = buildActParts({
    store: createMissionLedgerView(r.store),
    view: createMissionStoreView(r.store),
    audit: r.audit,
    machine,
    charters: {
      load: async () =>
        ({
          level: 1,
          mode: 'standard',
          workspace: { provider: 'e2b' },
          grant: { spend: { usd_per_day: 50 } },
          stop: { ends_on: '2999-01-01' },
        }) as unknown as MissionCharter,
    } as never,
    posture: async () => ({ ok: true }),
    constitution: async (): Promise<Constitution> => ({
      missions: { enabled: true, maxLevel: 4, maxUsdPerDay: 100 },
    }),
    defaultSandboxProvider: async () => undefined,
    briefs: {} as never,
    goals: {} as never,
    estimateUsd: () => 1,
    onStale: () => {},
    tokens: { tokenFor: async () => 'tok' },
    gitExec: undefined,
    now: () => new Date(r.clock.t),
  });
  return { r, act };
}

const repoAction = (over: Record<string, unknown> = {}) =>
  input({
    toolName: 'repo_create',
    class: 'repo_create',
    target: 'github:acme/habit-a',
    undoRecipe: { kind: 'repo', repo: 'acme/habit-a' },
    idempotencyKey: 'm1:-:repo_create:github:acme/habit-a',
    ...over,
  });

beforeEach(() => fetchMock.mockReset());

describe('buildActParts binds the L4 undo ports and the repo_create probe', () => {
  it('ledger.undo of a done repo_create reaches the repo undo port (PATCH archived), not no_undo_port', async () => {
    fetchMock.mockResolvedValue(answer(200));
    const { r, act } = parts();
    const run = await act.ledger.run(repoAction(), async () => ({ result: {} }));
    if (run.status !== 'ran') throw new Error(`not ran: ${run.status}`);
    const out = await act.ledger.undo(run.action.id, 'web:admin');
    expect(out).not.toMatchObject({ code: 'no_undo_port' });
    expect(out.ok).toBe(true);
    const [url, opts] = fetchMock.mock.calls[0] ?? [];
    expect(url).toBe('https://api.github.com/repos/acme/habit-a');
    expect(opts?.init?.method).toBe('PATCH');
    expect(r.store.getAction(run.action.id)?.state).toBe('undone');
  });

  it('service_create undo with the unbound provider fails closed: no_service_provider, not no_undo_port', async () => {
    const { r, act } = parts();
    const run = await act.ledger.run(
      input({
        toolName: 'service_create',
        class: 'service_create',
        target: 'service:postgres-neon',
        undoRecipe: { kind: 'service', name: 'postgres-neon' },
        idempotencyKey: 'm1:-:service_create:service:postgres-neon',
      }),
      async () => ({ result: {} }),
    );
    if (run.status !== 'ran') throw new Error(`not ran: ${run.status}`);
    const out = await act.ledger.undo(run.action.id, 'web:admin');
    expect(out).toEqual({ ok: false, code: 'undo_failed' });
    const undoRow = r.store.listActions('m1').find((a) => a.actionClass === 'undo');
    expect(undoRow?.resultJson).toContain('no_service_provider');
  });

  it('reconcile of an open repo_create intent calls the probe: a 200 settles it done', async () => {
    fetchMock.mockResolvedValue(answer(200));
    const { r, act } = parts();
    const rec = await act.ledger.record(repoAction());
    if (rec.status !== 'recorded') throw new Error(`not recorded: ${rec.status}`);
    r.clock.t += LEASE + 60_000;
    const out = await act.ledger.reconcile();
    expect(out.map((o) => o.id)).toEqual([rec.action.id]);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0]?.[1]?.init?.method).toBe('GET');
    expect(r.store.getAction(rec.action.id)?.state).toBe('done');
    expect(DAY).toBeTruthy();
  });
});

describe('createMarketProgress fills heldUsd', () => {
  it('sums the live held reservations next to the spent sum', async () => {
    const { r, act } = parts();
    const view = createMissionStoreView(r.store);
    for (const usd of [2, 3]) {
      const h = await act.budget.reserve({ missionId: 'm1', actor: 'system', usd, ttlMs: 60_000 });
      if (!h.ok) throw new Error(`reserve refused: ${h.code}`);
    }
    const row = (await createMarketProgress(view)()).find((p) => p.missionId === 'm1');
    expect(row).toMatchObject({ heldUsd: 5, spentUsd: 0 });
  });
});
