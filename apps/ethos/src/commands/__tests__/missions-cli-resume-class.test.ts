// `ethos missions resume-class <id> <class>` (plan missions Task 3.3 review, B1): the owner terminal lifts a
// breaker pause as actor `cli`; an agent's shell cannot; `show` prints each paused class.

import { describe, expect, it, vi } from 'vitest';
import { runMissionsCommand } from '../missions';
import { dataDir, env, errorOf, seed, standalone, storage } from './missions-cli-fixtures';

function go(args: string[], resumeClass = vi.fn(), shellEnv?: Record<string, string>) {
  const missions = {
    open: standalone.missions.open,
    transition: standalone.missions.transition,
    save: standalone.missions.save,
    decideIdea: standalone.missions.decideIdea,
    openQuestions: async () => [],
    recentFyis: async () => [],
    answerQuestion: vi.fn(),
    undoAction: vi.fn(),
    resumeClass,
  };
  return runMissionsCommand(args, {
    missions: missions as never,
    storage,
    dataDir,
    env,
    ...(shellEnv ? { shellEnv } : {}),
  });
}

describe('ethos missions resume-class', () => {
  it('an owner resumes a paused class from the CLI, as the actor cli', async () => {
    await seed();
    const resumeClass = vi.fn(async () => ({ ok: true as const }));
    const out = await go(['resume-class', 'habit-coach', 'deploy'], resumeClass);
    expect(resumeClass).toHaveBeenCalledWith('habit-coach', 'deploy', 'cli');
    expect(out.lines).toEqual(['habit-coach: deploy resumed']);
    expect(out.data).toEqual({ mission: { id: 'habit-coach', resumed: 'deploy' } });
  });

  it('is refused from an agent shell and nothing runs', async () => {
    await seed();
    const resumeClass = vi.fn();
    const err = await errorOf(
      go(['resume-class', 'habit-coach', 'deploy'], resumeClass, { ETHOS_AGENT_SHELL: '1' }),
    );
    expect(err.code).toBe('FORBIDDEN');
    expect(resumeClass).not.toHaveBeenCalled();
  });

  it('says why when the class is not paused, the mission is unknown or the lock is busy', async () => {
    await seed();
    const notPaused = await errorOf(
      go(
        ['resume-class', 'habit-coach', 'deploy'],
        vi.fn(async () => ({ ok: false as const, code: 'not_paused' })),
      ),
    );
    expect(notPaused.cause).toMatch(/not paused/);
    expect(notPaused.details).toEqual({ reason: 'not_paused' });
    const unknown = await errorOf(
      go(
        ['resume-class', 'nope', 'deploy'],
        vi.fn(async () => ({ ok: false as const, code: 'mission_not_found' })),
      ),
    );
    expect(unknown.code).toBe('NOT_FOUND');
    const busy = await errorOf(
      go(
        ['resume-class', 'habit-coach', 'deploy'],
        vi.fn(async () => null),
      ),
    );
    expect(busy.code).toBe('DB_BUSY');
    const usage = await errorOf(go(['resume-class', 'habit-coach']));
    expect(usage.code).toBe('INVALID_INPUT');
  });
});
