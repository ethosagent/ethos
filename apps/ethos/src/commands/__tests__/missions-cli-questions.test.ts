// `ethos missions questions` and `ethos missions answer` (Task 2.6a review, S5): the owner terminal
// reads the full question and answers it as `cli`; an agent's shell cannot.

import type { FyiSummary, OpenQuestion } from '@ethosagent/wiring';
import { describe, expect, it, vi } from 'vitest';
import { runMissionsCommand } from '../missions';
import { dataDir, env, errorOf, seed, standalone, storage } from './missions-cli-fixtures';

const LONG = `May I run terminal on workspace:local? danger\ncommand: ${'x'.repeat(400)}\nArgs sha: abc`;
const QUESTION: OpenQuestion = {
  id: 'q1',
  missionId: 'habit-coach',
  text: LONG,
  options: [{ label: 'Allow once', approve: true }, { label: 'Do not allow' }],
  recommended: 0,
  parkedItem: 'item-a',
  webOnly: true,
  parked: true,
  at: '2026-12-07T00:00:00.000Z',
};
const FYI: FyiSummary = {
  id: 'f1',
  text: 'Start v1?',
  decided: 'Start it',
  options: ['Start it', 'Not yet'],
  decidedIndex: 0,
  overridden: false,
  at: '2026-12-07T00:00:00.000Z',
};

function go(args: string[], shellEnv?: Record<string, string>) {
  const answerQuestion = vi.fn(async () => ({
    ok: true as const,
    kind: 'answered' as const,
    label: 'Allow once',
  }));
  const missions = {
    open: () => standalone.missions.open(),
    transition: standalone.missions.transition,
    decideIdea: standalone.missions.decideIdea,
    openQuestions: async () => [QUESTION],
    recentFyis: async () => [FYI],
    answerQuestion,
  };
  const out = runMissionsCommand(args, {
    missions: missions as never,
    storage,
    dataDir,
    env,
    ...(shellEnv ? { shellEnv } : {}),
  });
  return { out, answerQuestion };
}

describe('ethos missions questions', () => {
  it('prints the full text, the numbered options and the FYIs', async () => {
    await seed();
    const { lines } = await go(['questions', 'habit-coach']).out;
    const text = lines.join('\n');
    expect(text).toContain('x'.repeat(400));
    expect(text).toContain('  0: Allow once (suggested)');
    expect(text).toContain('  1: Do not allow');
    expect(text).toContain('Too long for a chat card');
    expect(text).toContain('FYI f1');
  });

  it('show says how many questions wait and where to read them', async () => {
    await seed();
    const { lines } = await go(['show', 'habit-coach']).out;
    expect(lines.join('\n')).toContain('Questions waiting for you: 1');
    expect(lines.join('\n')).toContain('ethos missions questions habit-coach');
  });
});

describe('ethos missions answer', () => {
  it('answers by number, label or skip as the actor cli', async () => {
    await seed();
    for (const [raw, option] of [
      ['0', 0],
      ['do not allow', 1],
      ['skip', 'skip'],
    ] as const) {
      const { out, answerQuestion } = go(['answer', 'habit-coach', 'q1', raw]);
      await out;
      expect(answerQuestion).toHaveBeenCalledWith({ questionId: 'q1', option, actor: 'cli' });
    }
  });

  it('is refused from an agent shell and changes nothing', async () => {
    await seed();
    const { out, answerQuestion } = go(['answer', 'habit-coach', 'q1', '0'], {
      ETHOS_AGENT_SHELL: '1',
    });
    const err = await errorOf(out);
    expect(err.code).toBe('FORBIDDEN');
    expect(err.cause).toContain('owner_terminal_required');
    expect(answerQuestion).not.toHaveBeenCalled();
  });

  it('an option that is not on the question is refused before anything is written', async () => {
    await seed();
    const { out, answerQuestion } = go(['answer', 'habit-coach', 'q1', '7']);
    expect((await errorOf(out)).code).toBe('INVALID_INPUT');
    expect(answerQuestion).not.toHaveBeenCalled();
  });
});
