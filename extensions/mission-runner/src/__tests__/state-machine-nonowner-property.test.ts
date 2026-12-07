import type { Mission, MissionActor, MissionPauseCode } from '@ethosagent/types';
import { describe, expect, it } from 'vitest';
import { isOwnerActor } from '../actor';
import { activation, charterDoc, yamlOf } from './fixtures';
import { runnerSetup } from './runner-fixtures';

type Setup = ReturnType<typeof runnerSetup>;
const ALL_CODES: MissionPauseCode[] = [
  'owner_paused',
  'reassign_pending',
  'charter_changed_outside_service',
  'charter_row_mismatch',
  'charter_invalid',
  'yolo_not_allowed',
  'missions_disabled',
];
const pauseWith = (code: MissionPauseCode, message = 'm') => ({
  state: 'paused' as const,
  pausedReason: { code, message },
});
const row = (s: Setup, id = 'm1'): Mission => {
  const m = s.store.getMission(id);
  if (m === null) throw new Error('missing');
  return m;
};

/** Mulberry32: a tiny seeded PRNG. */
function prng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

describe('property: non-owner sequences never raise or silently resume an owner pause', () => {
  it('200 seeded random sequences', async () => {
    const rnd = prng(0xc0ffee);
    const pick = <T>(xs: readonly T[]): T => xs[Math.floor(rnd() * xs.length)] as T;
    const NON_OWNER: MissionActor[] = ['mission:m1', 'reviewer', 'system'];
    for (let seq = 0; seq < 200; seq++) {
      const s = runnerSetup();
      const startLevel = pick([0, 1, 2, 3] as const);
      const startMode = pick(['standard', 'yolo'] as const);
      await s.activate(yamlOf(charterDoc({ id: 'm1', level: startLevel, mode: startMode })), 'm1');
      for (let step = 0; step < 12; step++) {
        const actor = pick(NON_OWNER);
        const before = row(s);
        const ownerPausedBefore = before.pausedReasonCode === 'owner_paused';
        const evBefore = s.store.events.length;
        try {
          switch (Math.floor(rnd() * 6)) {
            case 0:
              await s.service.save({
                yaml: yamlOf(
                  charterDoc({
                    id: 'm1',
                    level: pick([0, 1, 2, 3, 4] as const),
                    mode: pick(['standard', 'yolo'] as const),
                    title: pick(['A', 'B']),
                  }),
                ),
                actor: { id: actor },
              });
              break;
            case 1:
              s.machine.transition('m1', activation(s, 'm1'), actor);
              break;
            case 2:
              s.machine.transition('m1', pauseWith(pick(ALL_CODES)), actor);
              break;
            case 3:
              s.machine.transition(
                'm1',
                {
                  level: pick([0, 1, 2, 3, 4] as const),
                  mode: pick(['standard', 'yolo'] as const),
                },
                actor,
              );
              break;
            case 4:
              await s.runner.tick();
              break;
            default:
              s.machine.transition('m1', { pausedReason: null }, actor);
          }
        } catch {
          // refusals are expected; the invariants below are what matter
        }
        const after = row(s);
        expect(after.level).toBeLessThanOrEqual(before.level);
        if (before.mode === 'standard') expect(after.mode).toBe('standard');
        if (ownerPausedBefore && after.pausedReasonCode !== 'owner_paused') {
          // left owner_paused without an owner actor: must never happen
          expect(
            s.store.events.slice(evBefore).filter((e) => isOwnerActor({ id: e.actor })).length,
          ).toBeGreaterThan(0);
        }
      }
    }
  });
});
