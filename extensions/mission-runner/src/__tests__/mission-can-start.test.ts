// Task 2.4b fix S5: an ACP coding agent starts for a mission only when the mission may act, is at
// level 1 or above, and the charter's coding agent IS the runner being started. Enforcer:
// createMissionCanStart (act/can-start.ts), the `AcpMissionDeps.canStart` the runner asks before
// it touches the box.

import type { Mission, MissionCharter } from '@ethosagent/types';
import { describe, expect, it } from 'vitest';
import { createMissionCanStart } from '../act/can-start';

const guardFor = (level: number, codingAgent?: string, ok = true) => ({
  check: async () =>
    ok
      ? {
          ok: true as const,
          mission: { id: 'm1', level } as unknown as Mission,
          charter: {
            workspace: codingAgent ? { coding_agent: codingAgent } : {},
          } as unknown as MissionCharter,
        }
      : { ok: false as const, code: 'mission_paused' },
});
const registry = { has: (n: string) => n === 'claude' || n === 'gemini' };

describe('createMissionCanStart', () => {
  it('starts the charter default agent at level 1', async () => {
    const can = createMissionCanStart({ guard: guardFor(1), codingAgents: registry });
    expect(await can('m1', 'claude')).toEqual({ ok: true });
  });

  it('refuses a level 0 mission as above_level', async () => {
    const can = createMissionCanStart({ guard: guardFor(0), codingAgents: registry });
    expect(await can('m1', 'claude')).toEqual({ ok: false, code: 'above_level' });
  });

  it('refuses a runner that is not the charter coding agent', async () => {
    const can = createMissionCanStart({ guard: guardFor(1, 'gemini'), codingAgents: registry });
    expect(await can('m1', 'claude')).toEqual({ ok: false, code: 'coding_agent_mismatch' });
    expect(await can('m1', 'gemini')).toEqual({ ok: true });
  });

  it('refuses a charter coding agent that no runner registered', async () => {
    const can = createMissionCanStart({ guard: guardFor(1, 'ghost'), codingAgents: registry });
    expect(await can('m1', 'ghost')).toEqual({ ok: false, code: 'coding_agent_unknown' });
  });

  it('passes the guard refusal code through', async () => {
    const can = createMissionCanStart({
      guard: guardFor(1, undefined, false),
      codingAgents: registry,
    });
    expect(await can('m1', 'claude')).toEqual({ ok: false, code: 'mission_paused' });
  });

  it('a throwing guard is a thrown error, never an ok', async () => {
    const can = createMissionCanStart({
      guard: {
        check: async () => {
          throw new Error('down');
        },
      },
      codingAgents: registry,
    });
    await expect(can('m1', 'claude')).rejects.toThrow('down');
  });
});
