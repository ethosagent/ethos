// Shared by the Task 4.3 milestone tests: a world with v0 locked, a fake goal port that records the
// first message of every goal, and a fake evidence port the test steers.

import { type MilestoneEvidence, type MilestoneScope, MissionMilestones } from '../act/milestones';
import { canonicalJson } from '../charter';
import { sha256 } from '../sha256';
import type { WorldOptions } from './question-fixtures';
import { v0World } from './version-fixtures';

export interface GoalCall {
  milestoneId: string;
  attempt: number;
  firstMessage: string;
}

export const scopeOf = (n: number, paths: string[] = ['src/**']): MilestoneScope => ({
  title: `step ${n}`,
  goal: `do step ${n}`,
  paths,
});

/** v0 locked (spec and hash frozen), three planned milestones, steerable evidence. */
export function milestoneWorld(mode: 'standard' | 'yolo', o: WorldOptions = {}) {
  const w = v0World(mode, o);
  const specJson = canonicalJson({ version: 'v0', done_when: 'sign-up works' });
  const specSha256 = sha256(specJson);
  w.h.store.setVersionState('m1', 'v0', 'scoped', 'owner');
  w.h.store.lockVersionSpec('m1', 'v0', { specJson, specSha256 });
  w.h.store.setVersionState('m1', 'v0', 'locked');
  const goalCalls: GoalCall[] = [];
  const evidence: { next: MilestoneEvidence } = {
    next: { touched: ['src/a.ts'], passed: true, findings: [], summaryMd: 'did it' },
  };
  const milestones = new MissionMilestones({
    store: w.h.view,
    audit: w.h.audit,
    questions: w.questions,
    constitution: async () => w.constitution.now,
    atomic: <T>(fn: () => T): T => w.h.store.atomic(fn),
    charter: async () => w.c,
    goals: {
      start: async (i) => {
        goalCalls.push({
          milestoneId: i.milestoneId,
          attempt: i.attempt,
          firstMessage: i.firstMessage,
        });
        return { id: `g${goalCalls.length}` };
      },
    },
    evidence: { collect: async () => evidence.next },
  });
  milestones.plan('m1', 'v0', [scopeOf(0), scopeOf(1), scopeOf(2)]);
  return { ...w, milestones, goalCalls, evidence, specJson, specSha256 };
}

export type MilestoneWorld = ReturnType<typeof milestoneWorld>;
