// `ethos missions event <id> ci_failed <sha>` (plan missions Task 4.6): the call a bare repo's
// post-receive hook makes. It enqueues `{ source: 'event', event_ref: 'git:ci_failed:<sha>' }` as
// actor `cli`, refuses an agent shell, a bad sha, an unknown kind and a kind the charter does not list.

import { describe, expect, it, vi } from 'vitest';
import { runMissionsCommand } from '../missions';
import { dataDir, env, errorOf, seed, standalone, storage } from './missions-cli-fixtures';

const SHA = 'ab'.repeat(20);

function go(args: string[], enqueueWake = vi.fn(), shellEnv?: Record<string, string>) {
  const missions = {
    open: standalone.missions.open,
    transition: standalone.missions.transition,
    save: standalone.missions.save,
    decideIdea: standalone.missions.decideIdea,
    openQuestions: async () => [],
    recentFyis: async () => [],
    answerQuestion: vi.fn(),
    undoAction: vi.fn(),
    resumeClass: vi.fn(),
    enqueueWake,
  };
  return runMissionsCommand(args, {
    missions: missions as never,
    storage,
    dataDir,
    env,
    ...(shellEnv ? { shellEnv } : {}),
  });
}

describe('ethos missions event', () => {
  it('enqueues the git ci_failed wake with its event_ref, as the actor cli', async () => {
    await seed();
    const enqueueWake = vi.fn(async () => ({
      ok: true as const,
      wakeupId: 'w1',
      duplicate: false,
    }));
    const out = await go(['event', 'habit-coach', 'ci_failed', SHA], enqueueWake);
    expect(enqueueWake).toHaveBeenCalledWith(
      {
        missionId: 'habit-coach',
        source: 'event',
        reason: `git ci_failed ${SHA}`,
        trigger: { kind: 'git', event: 'ci_failed' },
        eventRef: `git:ci_failed:${SHA}`,
      },
      'cli',
    );
    expect(out.lines).toEqual(['habit-coach: ci_failed queued (w1)']);
  });

  it('is refused from an agent shell and nothing is queued', async () => {
    await seed();
    const enqueueWake = vi.fn();
    const err = await errorOf(
      go(['event', 'habit-coach', 'ci_failed', SHA], enqueueWake, { ETHOS_AGENT_SHELL: '1' }),
    );
    expect(err.code).toBe('FORBIDDEN');
    expect(enqueueWake).not.toHaveBeenCalled();
  });

  it('refuses a bad sha, an unknown kind and missing arguments before the queue is touched', async () => {
    await seed();
    const enqueueWake = vi.fn();
    for (const args of [
      ['event', 'habit-coach', 'ci_failed', 'abc'],
      ['event', 'habit-coach', 'ci_failed', `${SHA};rm`],
      ['event', 'habit-coach', 'deploy_failed', SHA],
      ['event', 'habit-coach', 'ci_failed'],
      ['event'],
    ]) {
      expect((await errorOf(go(args, enqueueWake))).code, args.join(' ')).toBe('INVALID_INPUT');
    }
    expect(enqueueWake).not.toHaveBeenCalled();
  });

  it('says why when the charter does not list the event, the mission is unknown or the lock is busy', async () => {
    await seed();
    const notListed = await errorOf(
      go(
        ['event', 'habit-coach', 'ci_failed', SHA],
        vi.fn(async () => ({ ok: false as const, code: 'event_not_in_charter' })),
      ),
    );
    expect(notListed.details).toEqual({ reason: 'event_not_in_charter' });
    const unknown = await errorOf(
      go(
        ['event', 'nope', 'ci_failed', SHA],
        vi.fn(async () => ({ ok: false as const, code: 'mission_not_found' })),
      ),
    );
    expect(unknown.code).toBe('NOT_FOUND');
    const busy = await errorOf(
      go(
        ['event', 'habit-coach', 'ci_failed', SHA],
        vi.fn(async () => null),
      ),
    );
    expect(busy.code).toBe('DB_BUSY');
    const full = await errorOf(
      go(
        ['event', 'habit-coach', 'ci_failed', SHA],
        vi.fn(async () => ({ ok: false as const, code: 'too_many_pending' })),
      ),
    );
    expect(full.details).toEqual({ reason: 'too_many_pending' });
    expect(full.cause).toContain('too many events waiting');
  });
});
