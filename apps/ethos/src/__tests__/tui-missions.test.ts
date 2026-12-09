import { createMissionsSlashCommands, type TuiMissionsDeps } from '@ethosagent/tui';
import type { Mission } from '@ethosagent/types';
import { missionStatusOf } from '@ethosagent/wiring';
import { describe, expect, it, vi } from 'vitest';
import { makeTuiSlashCommands } from '../lib/tui-capabilities';
import { buildTuiMissionsDeps } from '../lib/tui-missions';

// Enforcer: `makeTuiSlashCommands` merges the missions commands (apps/ethos/src/lib/tui-capabilities.ts),
// built from the loop's runtime by `buildTuiMissionsDeps` (apps/ethos/src/lib/tui-missions.ts).

const MISSION: Mission = {
  id: 'm1',
  personalityId: 'researcher',
  title: 'Weekly digest',
  charterPath: 'missions/m1.yaml',
  charterSha256: 'abc',
  grantVersion: 1,
  level: 0,
  mode: 'standard',
  state: 'active',
  traceId: 't',
  pausedReason: null,
  pausedReasonCode: null,
  stopReason: null,
  stopReasonCode: null,
  createdAt: '2026-12-01T00:00:00Z',
  updatedAt: '2026-12-01T00:00:00Z',
};
const CTX = { sessionKey: 's', personalityId: 'researcher' };

function commands(enabled: boolean, shellEnv: Record<string, string | undefined> = {}) {
  const view = {
    listMissions: () => [MISSION],
    getMission: (id: string) => (id === 'm1' ? MISSION : null),
    listEvents: () => [],
    listBacklog: () => [],
  };
  const transition = vi.fn<TuiMissionsDeps['missions']['transition']>(async (id) => ({
    ...MISSION,
    id,
    state: 'paused',
  }));
  const deps = buildTuiMissionsDeps({
    runtime: {
      missions: {
        open: async () => ({ view }),
        transition,
        openQuestions: async () => [],
        answerQuestion: async () => null,
        undoAction: async () => null,
      },
      personalities: {
        get: (id: string) => (id === 'researcher' ? { name: 'Researcher' } : undefined),
      },
    },
    enabled: async () => enabled,
    shellEnv,
  });
  const plugin = { getSlashHandler: () => undefined, getAllSlashCommands: () => [] };
  const cmds = makeTuiSlashCommands(plugin, undefined, createMissionsSlashCommands(deps));
  return { cmds, view, transition };
}

describe('TUI /missions through makeTuiSlashCommands', () => {
  it('lists the missions command', () => {
    expect(
      commands(true)
        .cmds.list()
        .map((c) => c.name),
    ).toContain('missions');
  });

  it('renders the status sentence when missions are enabled', async () => {
    const { cmds, view } = commands(true);
    const sentence = missionStatusOf(MISSION, view, {
      personalityName: 'Researcher',
      enabled: true,
    }).sentence;
    expect(await cmds.dispatch('missions', 'status m1', CTX)).toContain(sentence);
    expect(await cmds.dispatch('missions', '', CTX)).toContain(sentence);
  });

  it('answers with the disabled sentence, not an error, when missions are off', async () => {
    const { cmds, view } = commands(false);
    const on = missionStatusOf(MISSION, view, { personalityName: 'Researcher', enabled: true });
    const off = missionStatusOf(MISSION, view, { personalityName: 'Researcher', enabled: false });
    expect(off.sentence).not.toBe(on.sentence);
    expect(await cmds.dispatch('missions', 'status m1', CTX)).toContain(off.sentence);
    expect(cmds.list().map((c) => c.name)).toContain('missions');
  });

  it('leaves other names to the plugin path', async () => {
    expect(await commands(true).cmds.dispatch('nope', '', CTX)).toBeNull();
  });

  it('refuses resume from an agent shell and pauses as the owner otherwise', async () => {
    const shell = commands(true, { ETHOS_AGENT_SHELL: '1' });
    expect(await shell.cmds.dispatch('missions', 'resume m1', CTX)).toContain("agent's shell");
    const own = commands(true);
    expect(await own.cmds.dispatch('missions', 'pause m1', CTX)).toBe('m1: paused');
    expect(own.transition.mock.calls[0]?.[2]).toBe('owner:tui:local');
  });
});
