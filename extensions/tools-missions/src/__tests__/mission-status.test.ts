// Task 2.5b: `mission_status` (read-only) and `mission_report` (queues; never sends).
import type { Tool } from '@ethosagent/types';
import { describe, expect, it } from 'vitest';
import {
  createMissionReportTool,
  createMissionStatusTool,
  type MissionReportPort,
  type MissionStatusPort,
} from '../status';
import { BANNED, ctx } from './fixtures';

describe('mission_status', () => {
  const statusTool = (answer: Awaited<ReturnType<MissionStatusPort['statusOf']>>) => {
    const asked: Array<string | undefined> = [];
    const tool = createMissionStatusTool({
      status: {
        async statusOf(_c, missionId) {
          asked.push(missionId);
          return answer;
        },
      },
    }) as Tool;
    return { tool, asked };
  };

  it('returns the sentence the status port rendered, with its verb', async () => {
    const s = statusTool({ sentence: 'Habit coach is working.', verb: 'Pause' });
    const r = await s.tool.execute({ mission_id: 'habit-coach' }, ctx());
    expect(r.ok && r.value).toBe('Habit coach is working.');
    expect(r.ok && r.structured).toEqual({ verb: 'Pause' });
    expect(s.asked).toEqual(['habit-coach']);
  });

  it('with no id asks for the current personality mission', async () => {
    const s = statusTool({ sentence: 'Coach has no mission.', verb: 'New mission' });
    await s.tool.execute({}, ctx());
    expect(s.asked).toEqual([undefined]);
  });

  it('an unknown mission and a bad id are plain refusals', async () => {
    const none = statusTool(null);
    const r = await none.tool.execute({ mission_id: 'nope' }, ctx());
    expect(r).toMatchObject({ ok: false, code: 'not_available' });
    expect(await none.tool.execute({ mission_id: '../x' }, ctx())).toMatchObject({
      ok: false,
      code: 'input_invalid',
    });
    for (const w of BANNED) expect(JSON.stringify(r).includes(w), w).toBe(false);
  });

  it('is read-only: the port has no write method', () => {
    const port: MissionStatusPort = { statusOf: async () => null };
    expect(Object.keys(port)).toEqual(['statusOf']);
  });
});

describe('mission_report', () => {
  function reportTool(answer: Awaited<ReturnType<MissionReportPort['queue']>>) {
    const queued: Array<Record<string, unknown>> = [];
    const tool = createMissionReportTool({
      reports: {
        async queue(input) {
          queued.push(input as unknown as Record<string, unknown>);
          return answer;
        },
      },
    }) as Tool;
    return { tool, queued };
  }

  it('queues a report through the port and sends nothing itself', async () => {
    const s = reportTool({ queued: true });
    const r = await s.tool.execute({ mission_id: 'habit-coach' }, ctx());
    expect(r.ok && r.value).toContain('queued');
    expect(s.queued).toEqual([{ missionId: 'habit-coach', sessionKey: 'goal:g1:1' }]);
    for (const w of BANNED) expect(JSON.stringify(r).includes(w), w).toBe(false);
  });

  it('a refused queue is reported with its code', async () => {
    const r = await reportTool({ queued: false, code: 'not_found' }).tool.execute(
      { mission_id: 'habit-coach' },
      ctx(),
    );
    expect(r).toMatchObject({ ok: false, code: 'not_available' });
    expect(!r.ok && r.error).toContain('not_found');
  });

  it('requires a valid mission id', async () => {
    const s = reportTool({ queued: true });
    for (const a of [{}, { mission_id: '' }, { mission_id: 'A b' }]) {
      expect(await s.tool.execute(a, ctx())).toMatchObject({ ok: false, code: 'input_invalid' });
    }
    expect(s.queued).toHaveLength(0);
  });
});
