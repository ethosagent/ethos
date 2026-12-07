import type { MissionSummary } from '@ethosagent/web-contracts';
import { describe, expect, it, vi } from 'vitest';
import {
  createMissionQuestionPoller,
  createMissionQuestionRpc,
  type MissionQuestionRpc,
} from '../mission-question-poller';

// Enforcer for "a new open question notifies exactly once": `createMissionQuestionPoller`
// (apps/desktop/src/main/mission-question-poller.ts).

function mission(id: string, state: MissionSummary['state'] = 'active'): MissionSummary {
  return {
    id,
    personalityId: 'researcher',
    personalityName: 'Researcher',
    title: `Mission ${id}`,
    state,
    level: 0,
    mode: 'standard',
    levelLabel: 'Plans only',
    levelMeans: '',
    modeLabel: 'Asks you',
    pausedReason: null,
    pausedReasonCode: null,
    stopReason: null,
    stopReasonCode: null,
    updatedAt: '2026-12-07T00:00:00Z',
    ideasProposed: 0,
    status: { sentence: 's', verb: null },
  };
}

function harness(open: { value: Record<string, string[]> }, enabled = { value: true }) {
  const missions = [mission('m1'), mission('m2', 'stopped')];
  const rpc: MissionQuestionRpc = {
    list: async () => ({ enabled: enabled.value, missions }),
    questions: vi.fn(async (id: string) =>
      (open.value[id] ?? []).map((q) => ({ id: q, parkedItem: 'Merge the docs PR' })),
    ),
  };
  const notify = vi.fn();
  return { poller: createMissionQuestionPoller({ rpc, notify }), notify, rpc };
}

describe('mission question poller', () => {
  it('notifies once for a new open question and not again on a repeat poll', async () => {
    const open = { value: { m1: ['q1'] } };
    const { poller, notify } = harness(open);
    await poller.tick();
    await poller.tick();
    expect(notify).toHaveBeenCalledTimes(1);
    expect(notify.mock.calls[0]?.[0].id).toBe('m1');
    expect(notify.mock.calls[0]?.[1]).toBe('Merge the docs PR');
  });

  it('notifies for a second question, and again if an answered id is later reopened', async () => {
    const open = { value: { m1: ['q1'] } as Record<string, string[]> };
    const { poller, notify } = harness(open);
    await poller.tick();
    open.value = { m1: ['q1', 'q2'] };
    await poller.tick();
    expect(notify).toHaveBeenCalledTimes(2);
    open.value = {};
    await poller.tick();
    open.value = { m1: ['q2'] };
    await poller.tick();
    expect(notify).toHaveBeenCalledTimes(3);
  });

  it('skips stopped missions and notifies nothing when missions are disabled', async () => {
    const open = { value: { m2: ['q9'], m1: ['q1'] } };
    const off = { value: false };
    const { poller, notify, rpc } = harness(open, off);
    await poller.tick();
    expect(notify).not.toHaveBeenCalled();
    expect(rpc.questions).not.toHaveBeenCalled();
    off.value = true;
    await poller.tick();
    expect(rpc.questions).toHaveBeenCalledTimes(1);
    expect(rpc.questions).toHaveBeenCalledWith('m1');
  });

  it('reports an rpc failure and keeps polling', async () => {
    const onError = vi.fn();
    const rpc: MissionQuestionRpc = {
      list: vi.fn().mockRejectedValueOnce(new Error('down')).mockResolvedValue({
        enabled: true,
        missions: [],
      }),
      questions: async () => [],
    };
    const poller = createMissionQuestionPoller({ rpc, notify: vi.fn(), onError });
    await poller.tick();
    await poller.tick();
    expect(onError).toHaveBeenCalledTimes(1);
  });
});

describe('createMissionQuestionRpc', () => {
  it('posts the oRPC envelope and parses the reply', async () => {
    const calls: string[] = [];
    const rpc = createMissionQuestionRpc(
      () => 'http://127.0.0.1:3001',
      async (url, init) => {
        calls.push(`${url} ${init.body}`);
        return {
          ok: true,
          status: 200,
          json: async () => ({
            json: url.endsWith('/list')
              ? { enabled: true, missions: [] }
              : { questions: [{ id: 'q1', text: 't', options: ['a'], at: 'x' }], fyis: [] },
          }),
        };
      },
    );
    expect((await rpc.list()).enabled).toBe(true);
    expect((await rpc.questions('m1'))[0]?.id).toBe('q1');
    expect(calls).toEqual([
      'http://127.0.0.1:3001/rpc/missions/list {"json":{}}',
      'http://127.0.0.1:3001/rpc/missions/questions {"json":{"id":"m1"}}',
    ]);
  });
});
