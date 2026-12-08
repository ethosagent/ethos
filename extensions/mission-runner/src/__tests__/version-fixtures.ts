// Shared by the Task 4.1 / 4.2 version tests: a fake premortem LLM port, a fake version verifier and
// a world with v0 achieved and v1 a draft (the same shape `questions-binding.test.ts` seeds).

import type { MissionActor, VerificationLevel } from '@ethosagent/types';
import type { VersionVerifierPort } from '../act/versions';
import type { PremortemPort } from '../think/premortem';
import { type World, type WorldOptions, world } from './question-fixtures';

/** The actor that answers a scope question in the version tests. */
export const OWNER: MissionActor = 'web:admin';

export const V0 = { id: 'v0', done_when: 'sign-up works' };
export const V1 = { id: 'v1', done_when: 'payments work' };

/** Two risks, each with a mapped check: what a good model returns. */
export const MAPPED = {
  risks: [
    { id: 'r1', text: 'a reset token is reused', checkIds: ['c1'] },
    { id: 'r2', text: 'a session survives login', checkIds: ['c2'] },
  ],
  checks: [
    { id: 'c1', text: 'a used reset token is rejected' },
    { id: 'c2', text: 'the session id rotates on login' },
  ],
};

/** `r2` names a check that does not exist: the model forgot to map it. */
export const UNMAPPED = {
  risks: [
    { id: 'r1', text: 'a reset token is reused', checkIds: ['c1'] },
    { id: 'r2', text: 'a session survives login', checkIds: [] },
  ],
  checks: [{ id: 'c1', text: 'a used reset token is rejected' }],
};

/** A fake LLM port: returns `out` (a function of the call number) and counts calls. */
export function fakeLlm(out: object | ((n: number) => object) = MAPPED) {
  const calls: Array<{ versionId: string }> = [];
  const port: PremortemPort = {
    draft: async (input) => {
      calls.push({ versionId: input.versionId });
      return typeof out === 'function' ? (out as (n: number) => unknown)(calls.length) : out;
    },
  };
  return { port, calls };
}

export function fakeVerifier(result: { passed: boolean; level: VerificationLevel }) {
  const calls: Array<{ versionId: string; specSha256: string; skipped?: readonly string[] }> = [];
  const port: VersionVerifierPort = {
    verify: async (input) => {
      calls.push({
        versionId: input.versionId,
        specSha256: input.specSha256,
        ...(input.skipped ? { skipped: input.skipped } : {}),
      });
      return result;
    },
  };
  return { port, calls };
}

/** v0 achieved, v1 a draft. `versionsDeps` reach `MissionVersions` (a premortem port, the clock...). */
export function versionWorld(mode: 'standard' | 'yolo', o: WorldOptions = {}): World {
  const w = world(mode, { versions: [V0, V1], ...o });
  w.h.store.insertVersion({
    missionId: 'm1',
    versionId: 'v0',
    ordinal: 0,
    title: 'v0',
    doneWhenMd: V0.done_when,
  });
  w.h.store.setVersionState('m1', 'v0', 'achieved');
  w.h.store.insertVersion({
    missionId: 'm1',
    versionId: 'v1',
    ordinal: 1,
    title: 'v1',
    doneWhenMd: V1.done_when,
  });
  return w;
}

/** v0 only, still a draft: the first version, which needs no premortem. */
export function v0World(mode: 'standard' | 'yolo', o: WorldOptions = {}): World {
  const w = world(mode, { versions: [V0], ...o });
  w.h.store.insertVersion({
    missionId: 'm1',
    versionId: 'v0',
    ordinal: 0,
    title: 'v0',
    doneWhenMd: V0.done_when,
  });
  return w;
}
