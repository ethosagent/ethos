import type { Mission } from '@ethosagent/types';
import { renderMissionStatus } from '@ethosagent/wiring';
import { describe, expect, it, vi } from 'vitest';
import { createMissionsSlashCommands, type TuiMissionsDeps } from '../missions-commands';

// Surface-table row "TUI" (P5): the status sentence, the list, answer, pause, resume, undo.
// Enforcer: `createMissionsSlashCommands` (apps/tui/src/missions-commands.ts), whose sentences come
// from `missionStatusOf` -> `renderMissionStatus`.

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

function harness(agentShell = false, title: string = MISSION.title) {
  const shown: Mission = { ...MISSION, title };
  const transition = vi.fn<TuiMissionsDeps['missions']['transition']>(async (id, change) => ({
    ...MISSION,
    id,
    state: change.state ?? MISSION.state,
  }));
  const answerQuestion = vi.fn<TuiMissionsDeps['missions']['answerQuestion']>(async () => ({
    ok: true,
    kind: 'answered',
    label: 'Yes',
  }));
  const undoAction = vi.fn<TuiMissionsDeps['missions']['undoAction']>(async () => null);
  const deps: TuiMissionsDeps = {
    missions: {
      open: async () => ({
        view: {
          listMissions: () => [shown],
          getMission: (id) => (id === 'm1' ? shown : null),
          listEvents: () => [],
          listBacklog: () => [],
        },
      }),
      transition,
      openQuestions: async () => [
        {
          id: 'q1',
          missionId: 'm1',
          text: 'Merge?',
          options: [{ label: 'Yes', approve: true }, { label: 'Do not allow' }],
          parked: false,
          at: '2026-12-01T00:00:00Z',
        },
      ],
      answerQuestion,
      undoAction,
    },
    personalityName: () => 'Researcher',
    enabled: async () => true,
    agentShell,
  };
  const cmds = createMissionsSlashCommands(deps);
  const run = (args: string) =>
    cmds.dispatch('missions', args, { sessionKey: 's', personalityId: 'researcher' });
  return { run, transition, answerQuestion, undoAction, cmds };
}

describe('TUI missions (surface matrix, clients)', () => {
  it('list and status print the renderMissionStatus sentence, the same string as every surface', async () => {
    const { run } = harness();
    const sentence = renderMissionStatus({
      mission: MISSION,
      personality: { name: 'Researcher' },
      missionsEnabled: true,
    }).sentence;
    expect(await run('list')).toContain(sentence);
    expect(await run('status m1')).toContain(sentence);
  });

  it('pause moves the mission to paused as owner:tui:local', async () => {
    const { run, transition } = harness();
    await run('pause m1');
    expect(transition).toHaveBeenCalledWith(
      'm1',
      expect.objectContaining({ state: 'paused' }),
      'owner:tui:local',
    );
  });

  it('resume moves the mission to active as owner:tui:local', async () => {
    const { run, transition } = harness();
    await run('resume m1');
    expect(transition).toHaveBeenCalledWith('m1', { state: 'active' }, 'owner:tui:local');
  });

  it('undo calls undoAction with the action id', async () => {
    const { run, undoAction } = harness();
    await run('undo act1');
    expect(undoAction).toHaveBeenCalledWith('act1', 'owner:tui:local');
  });

  it('answer maps an option label to its index', async () => {
    const { run, answerQuestion } = harness();
    await run('answer m1 q1 yes');
    expect(answerQuestion).toHaveBeenCalledWith({
      questionId: 'q1',
      option: 0,
      actor: 'owner:tui:local',
    });
  });

  it('answer accepts a multi-word option label', async () => {
    const { run, answerQuestion } = harness();
    await run('answer m1 q1 do not allow');
    expect(answerQuestion).toHaveBeenCalledWith({
      questionId: 'q1',
      option: 1,
      actor: 'owner:tui:local',
    });
  });

  it('an undo that throws is answered with its message, not an unhandled rejection', async () => {
    const { run, undoAction } = harness();
    undoAction.mockRejectedValueOnce(new Error('ledger_closed: nope'));
    expect(await run('undo act1')).toContain('ledger_closed');
  });

  it('control characters and escape sequences in a title never reach the terminal', async () => {
    const { run } = harness(false, 'Digest\u001b[2J\u001b]0;pwned\u0007\u0000\u009b31m!');
    for (const out of [(await run('list')) ?? '', (await run('status m1')) ?? '']) {
      expect(out).toContain('Digest');
      // biome-ignore lint/suspicious/noControlCharactersInRegex: asserting none remain
      expect(/[\u0000-\u0009\u000b-\u001f\u007f-\u009f]/.test(out)).toBe(false);
    }
  });

  it('resume, answer and undo refuse from an agent shell and call nothing', async () => {
    const { run, transition, answerQuestion, undoAction } = harness(true);
    await run('resume m1');
    await run('answer m1 q1 0');
    await run('undo act1');
    expect(transition).not.toHaveBeenCalled();
    expect(answerQuestion).not.toHaveBeenCalled();
    expect(undoAction).not.toHaveBeenCalled();
  });

  it('is registered as one /missions command and ignores other names', async () => {
    const { cmds } = harness();
    expect(cmds.list().map((c) => c.name)).toEqual(['missions']);
    expect(await cmds.dispatch('other', '', { sessionKey: 's', personalityId: 'p' })).toBeNull();
  });
});
