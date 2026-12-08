// The breaker's 4th trip under YOLO (plan D1, owner extra b): instead of holding the class for the owner at
// once, the failing calls are diagnosed with the same classifier. Outside Ethos (environment, the agent's
// code): the cool-downs start again with the diagnosis recorded (`breaker_diagnosed`), at most
// `DIAGNOSIS_CAP` times. An Ethos bug: held (`breaker_held` with `ethos_bug`), a loud FYI and the
// `ethos_bug_suspected` blocked reason. Never an owner question. Enforcer: `MissionCircuitBreaker.#pause` /
// `#diagnose` (act/circuit-breaker.ts), `breakerEthosBug`, `BlockedTracker`.

import { describe, expect, it } from 'vitest';
import {
  BREAKER_COOLDOWN_MAX_MS,
  breakerEthosBug,
  coolDownMs,
  isClassPaused,
  MAX_AUTO_RESUMES,
} from '../act/circuit-breaker';
import { DIAGNOSIS_CAP } from '../act/diagnose';
import { noteBlocked, openBlockedAll } from '../tell/blocked';
import { payloadOf, world } from './breaker-fixtures';

const MIN = 60 * 1000;
type W = ReturnType<typeof world>;

const NETWORK = { error: 'getaddrinfo ENOTFOUND api.fly.io' };
const STREAM = { error: 'Codex Responses API stream error: no detail' };

const trip = async (w: W, result: Record<string, unknown>) => {
  w.clock.t += MIN;
  await w.failDeploy(result);
  await w.failDeploy(result);
  return w.breaker.check('m1');
};

/** Trips and auto-resumes `MAX_AUTO_RESUMES` times, so the next trip is the 4th. */
async function spendAutoResumes(w: W, result: Record<string, unknown>) {
  for (let n = 0; n < MAX_AUTO_RESUMES; n++) {
    await trip(w, result);
    w.clock.t += coolDownMs(n);
    await w.breaker.check('m1');
    expect(isClassPaused(w.view, 'm1', 'deploy')).toBe(false);
  }
}

const decisions = (w: W, code: string) =>
  w.events('decision').filter((e) => payloadOf(e).code === code);

describe('the 4th breaker trip under YOLO is diagnosed, never asked', () => {
  it('an environment cause restarts the cool-downs with the diagnosis recorded', async () => {
    const w = world('yolo');
    await spendAutoResumes(w, NETWORK);
    await trip(w, NETWORK);
    expect(decisions(w, 'breaker_held')).toEqual([]);
    const [d] = decisions(w, 'breaker_diagnosed');
    expect(d?.actor).toBe('mission:auto');
    expect(payloadOf(d)).toMatchObject({
      policy: 'yolo.breaker.diagnose',
      via: 'mission_yolo',
      class: 'deploy',
      cause: 'environment',
      rule: 'network',
      ethos_bug: false,
      action: 'resume',
      diagnoses: 1,
    });
    expect(String(payloadOf(d).evidence_excerpt)).toContain('ENOTFOUND api.fly.io');
    expect(w.questions.recentFyis('m1')[0]?.text).toContain('resumes on its own in 15 minutes');
    expect(w.questions.recentFyis('m1')[0]?.text).toContain('Diagnosis: the goal could not reach');
    // Count reset: the class resumes after the first cool-down again.
    w.clock.t += coolDownMs(0);
    await w.breaker.check('m1');
    expect(isClassPaused(w.view, 'm1', 'deploy')).toBe(false);
    expect(w.events('question')).toHaveLength(0);
  });

  it('is capped: after DIAGNOSIS_CAP diagnosed restarts the class is held', async () => {
    const w = world('yolo');
    await trip(w, NETWORK);
    // Each round waits out the longest cool-down, so every pause ends, then trips again.
    for (let i = 0; i < 40 && decisions(w, 'breaker_held').length === 0; i++) {
      w.clock.t += BREAKER_COOLDOWN_MAX_MS;
      await w.breaker.check('m1');
      await trip(w, NETWORK);
    }
    expect(decisions(w, 'breaker_diagnosed')).toHaveLength(DIAGNOSIS_CAP);
    expect(decisions(w, 'breaker_held')).toHaveLength(1);
    expect(isClassPaused(w.view, 'm1', 'deploy')).toBe(true);
    expect(w.events('question')).toHaveLength(0);
  });

  it('an Ethos bug holds the class, alerts loudly and opens ethos_bug_suspected', async () => {
    const w = world('yolo');
    await spendAutoResumes(w, STREAM);
    await trip(w, STREAM);
    const [held] = decisions(w, 'breaker_held');
    expect(payloadOf(held)).toMatchObject({
      policy: 'yolo.breaker.hold',
      cause: 'ethos_bug',
      rule: 'provider_stream_error',
      ethos_bug: true,
    });
    expect(decisions(w, 'breaker_diagnosed')).toEqual([]);
    const fyi = w.questions.recentFyis('m1')[0]?.text ?? '';
    expect(fyi).toContain('This looks like an Ethos bug:');
    expect(fyi).toContain('It stays paused until you resume it.');
    expect(w.cards.at(-1)?.kind).toBe('fyi');
    w.clock.t += 10 * 60 * MIN;
    await w.breaker.check('m1');
    expect(isClassPaused(w.view, 'm1', 'deploy')).toBe(true);
    const bug = breakerEthosBug(w.store.listEvents('m1'));
    expect(bug?.summary).toContain("the model provider's stream failed");
    expect(w.events('question')).toHaveLength(0);
    // The tracker's input: the open reason carries the sentence.
    noteBlocked(
      { store: w.view, audit: w.s.audit },
      w.mission(),
      'ethos_bug_suspected',
      undefined,
      [bug?.summary, bug?.goalId, bug?.excerpt].join('\n'),
    );
    const open = openBlockedAll(w.store.listEvents('m1')).find(
      (r) => r.code === 'ethos_bug_suspected',
    );
    expect(open?.sentence).toMatch(
      /^This looks like an Ethos bug: the model provider's stream failed/,
    );
    // The owner's resume clears it.
    expect(await w.breaker.unpause('m1', 'deploy', 'cli')).toEqual({ ok: true });
    expect(breakerEthosBug(w.store.listEvents('m1'))).toBeUndefined();
  });
});
