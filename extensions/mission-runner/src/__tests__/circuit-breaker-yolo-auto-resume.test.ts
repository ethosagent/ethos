// Under YOLO a breaker pause ends on its own (`MissionCircuitBreaker.check`, `#autoResume`): after a
// cool-down of 15 minutes, doubling per earlier auto-resume, with a `decision` row by `mission:auto`
// (via `mission_yolo`, policy `yolo.breaker.auto_resume`) and a stored FYI. After `MAX_AUTO_RESUMES`
// the next trip holds the class (`breaker_held`) until the owner resumes it. Never a question.

import { describe, expect, it } from 'vitest';
import {
  BREAKER_COOLDOWN_MAX_MS,
  coolDownMs,
  isClassPaused,
  MAX_AUTO_RESUMES,
} from '../act/circuit-breaker';
import { HOUR, payloadOf, world } from './breaker-fixtures';

const MIN = 60 * 1000;

type W = ReturnType<typeof world>;

const trip = async (w: W) => {
  // Failures finished at the resume instant are counted as before it (`counted_until`).
  w.clock.t += MIN;
  await w.failDeploy();
  await w.failDeploy();
  return w.breaker.check('m1');
};

const decisionsOf = (w: W, code: string) =>
  w.events('decision').filter((e) => payloadOf(e).code === code);

describe('YOLO breaker auto-resume', () => {
  it('the cool-down is 15 minutes, doubling, capped', () => {
    expect(coolDownMs(0)).toBe(15 * MIN);
    expect(coolDownMs(1)).toBe(30 * MIN);
    expect(coolDownMs(2)).toBe(60 * MIN);
    expect(coolDownMs(20)).toBe(BREAKER_COOLDOWN_MAX_MS);
  });

  it('resumes the class after the cool-down, records the decision and an FYI, never asks', async () => {
    const w = world('yolo');
    expect(await trip(w)).toMatchObject({ tripped: true, pausedClass: 'deploy' });
    expect(w.questions.recentFyis('m1')[0]?.text).toContain('resumes on its own in 15 minutes');
    w.clock.t += 14 * MIN;
    await w.breaker.check('m1');
    expect(isClassPaused(w.view, 'm1', 'deploy')).toBe(true);
    w.clock.t += 1 * MIN;
    expect(await w.breaker.check('m1')).toEqual({ tripped: false });
    expect(isClassPaused(w.view, 'm1', 'deploy')).toBe(false);
    const resume = w.events('breaker').at(-1);
    expect(resume?.actor).toBe('mission:auto');
    expect(payloadOf(resume)).toMatchObject({ class: 'deploy', paused: false, auto_resume: true });
    const [d] = decisionsOf(w, 'breaker_auto_resume');
    expect(d?.actor).toBe('mission:auto');
    expect(payloadOf(d)).toMatchObject({
      policy: 'yolo.breaker.auto_resume',
      via: 'mission_yolo',
      class: 'deploy',
      auto_resumes: 1,
    });
    expect(typeof payloadOf(d).reasoning).toBe('string');
    expect(w.questions.recentFyis('m1')[0]?.text).toContain('Deploying resumed on its own');
    expect(w.events('question')).toHaveLength(0);
  });

  it('the failures before the resume do not trip it again', async () => {
    const w = world('yolo');
    await trip(w);
    await w.failDeploy();
    await w.failDeploy();
    w.clock.t += 15 * MIN;
    expect(await w.breaker.check('m1')).toEqual({ tripped: false });
    expect(isClassPaused(w.view, 'm1', 'deploy')).toBe(false);
  });

  it('doubles the cool-down per re-trip, then holds the class with a decision and an FYI, not a question', async () => {
    const w = world('yolo');
    for (let n = 0; n < MAX_AUTO_RESUMES; n++) {
      await trip(w);
      expect(isClassPaused(w.view, 'm1', 'deploy')).toBe(true);
      w.clock.t += coolDownMs(n) - MIN;
      await w.breaker.check('m1');
      expect(isClassPaused(w.view, 'm1', 'deploy')).toBe(true);
      w.clock.t += MIN;
      await w.breaker.check('m1');
      expect(isClassPaused(w.view, 'm1', 'deploy')).toBe(false);
    }
    expect(decisionsOf(w, 'breaker_auto_resume')).toHaveLength(MAX_AUTO_RESUMES);
    await trip(w);
    const [held] = decisionsOf(w, 'breaker_held');
    expect(held?.actor).toBe('mission:auto');
    expect(payloadOf(held)).toMatchObject({ policy: 'yolo.breaker.hold', via: 'mission_yolo' });
    expect(w.questions.recentFyis('m1')[0]?.text).toContain('stays paused until you resume it');
    w.clock.t += 10 * HOUR;
    await w.breaker.check('m1');
    expect(isClassPaused(w.view, 'm1', 'deploy')).toBe(true);
    expect(w.events('question')).toHaveLength(0);
    // The owner's resume starts the count again: the next trip waits 15 minutes again.
    expect(await w.breaker.unpause('m1', 'deploy', 'cli')).toEqual({ ok: true });
    await trip(w);
    expect(w.questions.recentFyis('m1')[0]?.text).toContain('resumes on its own in 15 minutes');
  });

  it('an auto-resume row by anyone but mission:auto, or without auto_resume, does not unpause', async () => {
    const w = world('yolo');
    await trip(w);
    w.s.audit.append({
      missionId: 'm1',
      kind: 'breaker',
      actor: 'system',
      payload: { class: 'deploy', paused: false, auto_resume: true },
    });
    w.s.audit.append({
      missionId: 'm1',
      kind: 'breaker',
      actor: 'mission:auto',
      payload: { class: 'deploy', paused: false },
    });
    expect(isClassPaused(w.view, 'm1', 'deploy')).toBe(true);
  });
});
