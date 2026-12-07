import type { Mission } from '@ethosagent/types';
import { renderMissionStatus } from '@ethosagent/wiring';
import { describe, expect, it, vi } from 'vitest';
import { chromeStatus, createMissionsClient, parseMissionList } from '../missions';

// Surface-table row "VS Code extension" (P5): status in the personality chrome; answer, pause, undo
// as commands. The sentence is the CLI's `status.sentence` (`renderMissionStatus`); the extension
// shows it unchanged. Enforcer: `chromeStatus` and `createMissionsClient` (src/missions.ts).

const MISSION: Pick<
  Mission,
  | 'title'
  | 'state'
  | 'level'
  | 'pausedReason'
  | 'pausedReasonCode'
  | 'stopReason'
  | 'stopReasonCode'
  | 'personalityId'
> & { id: string } = {
  id: 'm1',
  title: 'Weekly digest',
  state: 'active',
  level: 0,
  pausedReason: null,
  pausedReasonCode: null,
  stopReason: null,
  stopReasonCode: null,
  personalityId: 'researcher',
};

const SENTENCE = renderMissionStatus({
  mission: MISSION,
  personality: { name: 'Researcher' },
  missionsEnabled: true,
}).sentence;

const LIST_JSON = JSON.stringify({
  ok: true,
  missions: [{ ...MISSION, status: { sentence: SENTENCE, verb: 'Pause' } }],
});

describe('VS Code missions (surface matrix, clients)', () => {
  it('the chrome shows the renderMissionStatus sentence for the open personality', () => {
    const rows = parseMissionList(LIST_JSON);
    expect(chromeStatus(rows, 'researcher')).toBe(SENTENCE);
    expect(chromeStatus(rows, 'other')).toBeNull();
  });

  it('pause, answer and undo run the matching ethos missions verbs', async () => {
    const run = vi.fn(async () => JSON.stringify({ ok: true }));
    const client = createMissionsClient(run);
    await client.pause('m1');
    await client.answer('m1', 'q1', 1);
    await client.undo('m1', 'act1');
    expect(run.mock.calls.map((c) => c[0].join(' '))).toEqual([
      'missions pause m1 --json',
      'missions answer m1 q1 1 --json',
      'missions undo m1 act1 --json',
    ]);
  });

  it('a failed CLI answer (ok: false) throws instead of reading as success', () => {
    expect(() => parseMissionList(JSON.stringify({ ok: false }))).toThrow();
  });
});
