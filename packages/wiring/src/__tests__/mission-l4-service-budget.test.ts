// Task 5.2 wiring: the composed loop gives `service_create` the runtime's `MissionBudget`, so a paid
// service takes a hold (or is refused by a refused hold) instead of `budget_unavailable`. The service
// provider is the only fake: `UNBOUND_SERVICES` is replaced with one that is available.
import type { ToolContext } from '@ethosagent/types';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { type ActRig, actRig } from './mission-act-rig';

vi.mock('../mission-act-wiring', async (orig) => ({
  ...(await orig<typeof import('../mission-act-wiring')>()),
  UNBOUND_SERVICES: {
    available: async () => true,
    create: async () => ({ ok: true }),
    archive: async () => ({ ok: true }),
  },
}));

const endsOn = new Date(Date.now() + 30 * 86_400_000).toISOString().slice(0, 10);
const charter = (usdPerDay: number): string =>
  [
    'id: m1',
    'title: Mission m1',
    'personality: engineer',
    'outcome: Ship the thing people use',
    'level: 1',
    'mode: standard',
    'versions:',
    '  - id: v0',
    '    done_when: it works',
    `grant: { spend: { usd_per_day: ${usdPerDay} } }`,
    'workspace: { provider: e2b }',
    `stop: { ends_on: ${endsOn} }`,
    '',
  ].join('\n');

const ctx = {
  sessionId: 'sid',
  sessionKey: 'mission:m1',
  platform: 'cli',
  workingDir: '/work',
  personalityId: 'engineer',
  currentTurn: 1,
  messageCount: 1,
  abortSignal: new AbortController().signal,
  emit: () => {},
  resultBudgetChars: 10_000,
} as unknown as ToolContext;

let rig: ActRig;
afterEach(async () => rig.dispose());

async function activate(usdPerDay: number) {
  rig = actRig();
  const res = await rig.rt.save({ yaml: charter(usdPerDay), actor: { id: 'cli' } });
  if (!res.ok) throw new Error(`save failed: ${res.code} ${res.message}`);
  await rig.rt.transition(
    'm1',
    { state: 'active', expectedCharterSha256: res.charterSha256 },
    'cli',
  );
}

describe('service_create in the composed loop has the runtime budget', () => {
  it('a paid service takes a budget hold and settles it with the action', async () => {
    await activate(10);
    const out = await rig.tools.get('service_create')?.execute({ name: 'pg', usd: 4 }, ctx);
    expect(out).toEqual({ ok: true, value: 'created service pg' });
    const { view } = await rig.rt.open();
    expect(view.listReservations('m1')).toMatchObject([{ state: 'spent', spentUsd: 4 }]);
  });

  it('a hold the budget refuses refuses the service (not budget_unavailable)', async () => {
    await activate(1);
    const out = await rig.tools.get('service_create')?.execute({ name: 'pg', usd: 4 }, ctx);
    expect(out).toMatchObject({ ok: false, code: 'not_available' });
    expect((out as { error: string }).error).toMatch(/^budget_refused: /);
    const { view } = await rig.rt.open();
    expect(view.listActions('m1')).toEqual([]);
  });
});
