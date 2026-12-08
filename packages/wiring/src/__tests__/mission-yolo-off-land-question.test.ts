// A2 leftover: a goal `mission:auto` accepted under YOLO is `completed` but unmerged when the owner turns YOLO
// off. The merge gate (`landableAt`) no longer counts the mission's accept and a person cannot accept a
// `completed` goal, so the lander asks ONE owner question per goal attempt, `land_yolo_accepted`, "Land" / "Leave".
// "Land" writes a person's accept row for that attempt, which `humanAcceptedAt` honours, and the merge goes through.
// Enforcers: `MissionLander` (#ownerLands, extensions/mission-runner/src/act/land.ts), `createLandYoloAcceptedPort`
// and `yoloAcceptedAttempt` (mission-verified-sha.ts), `MissionDecisionService.ask` (the only question writer).
import { SQLiteGoalStore } from '@ethosagent/goal-store';
import {
  createMissionAuditView,
  createMissionStateMachine,
  createMissionStoreView,
  type LandPort,
  MissionAudit,
  MissionDecisionService,
  MissionLander,
} from '@ethosagent/mission-runner';
import { SQLiteMissionStore } from '@ethosagent/mission-store';
import { describe, expect, it } from 'vitest';
import { createLandYoloAcceptedPort, landableAt } from '../mission-verified-sha';

const SHA = 'd'.repeat(40);

function rig(o: { yolo?: boolean } = {}) {
  const raw = new SQLiteMissionStore(':memory:');
  raw.insertMission({
    id: 'm1',
    personalityId: 'engineer',
    title: 'Habit Coach',
    charterPath: 'missions/m1/charter.yaml',
    charterSha256: 'a'.repeat(64),
    level: 2,
    mode: 'yolo',
    traceId: 't',
  });
  const view = createMissionStoreView(raw);
  const audit = new MissionAudit(createMissionAuditView(raw));
  const { machine } = createMissionStateMachine({ store: raw, audit });
  const yolo = o.yolo === true;
  const questions = new MissionDecisionService({
    store: view,
    audit,
    machine,
    constitution: async () => ({ missions: { enabled: true, allowYolo: yolo } }),
    atomic: (fn) => raw.atomic(fn),
  });

  // The goal: accepted by the mission under YOLO at attempt 1, verified (sandboxed) at SHA, completed, unmerged.
  const goals = new SQLiteGoalStore(':memory:');
  const g = goals.create({
    userId: 'u',
    personalityId: 'engineer',
    origin: 'mission:m1',
    title: 'Sign-up form',
    goalText: 'Add the form',
  });
  goals.appendEvent(g.id, 'verify_done', { attemptN: 1, sha: SHA, sandboxed: true });
  goals.recordReview(g.id, 1, {
    kind: 'accept',
    note: 'YOLO accept',
    decidedBy: 'mission:auto',
    via: 'mission_yolo',
  });
  goals.updateStatus(g.id, 'completed', { verificationLevel: 'human', verifiedSha: SHA });

  const calls: string[] = [];
  let merged = false;
  const port: LandPort = {
    remoteOf: async () => '/srv/app.git',
    onDefault: async () => merged,
    call: async (_m, goalId, tool) => {
      calls.push(tool);
      if (tool === 'git_push') return { ok: true };
      // The merge gate's own predicate, with YOLO as the test has it NOW.
      if (!landableAt(goals, goalId, SHA, yolo)) return { ok: false, code: 'not_verified' };
      merged = true;
      return { ok: true };
    },
    yoloOf: async () => yolo,
  };
  const lander = new MissionLander({
    view: {
      getMission: (id) => view.getMission(id),
      hasEvent: (m, k, r) => view.hasEvent(m, k, r),
      listBacklog: () => [
        {
          id: 'i1',
          missionId: 'm1',
          versionId: 'v0',
          milestoneId: null,
          sourceKind: 'plan',
          sourceRef: 'v0',
          title: 'Sign-up form',
          bodyMd: 'Add the form',
          kind: 'code',
          rank: 1,
          state: 'done',
          decisionEventId: null,
          goalId: g.id,
          createdAt: '2026-12-09T00:00:00.000Z',
          updatedAt: '2026-12-09T00:00:00.000Z',
        },
      ],
    },
    goals,
    audit,
    port,
    yoloAccepted: createLandYoloAcceptedPort(
      goals,
      (...a) => goals.recordReview(...a),
      () => questions,
    ),
  });
  const land = () => lander.landVerified({ id: 'm1', level: 2 });
  const questionRows = () => raw.listEvents('m1').filter((e) => e.kind === 'question');
  const personAccepts = () =>
    goals
      .listReviews(g.id)
      .filter((r) => r.kind === 'accept' && !r.decidedBy.startsWith('mission:'));
  return {
    land,
    questions,
    questionRows,
    personAccepts,
    calls,
    merged: () => merged,
    goalId: g.id,
  };
}

describe('land_yolo_accepted: the owner lands a YOLO-accepted goal after YOLO turned off', () => {
  it('asks ONE question per goal attempt, Land or Leave, and the item stays yolo_off meanwhile', async () => {
    const r = rig();
    const first = await r.land();
    expect(first.blocked).toEqual({ goalId: r.goalId, code: 'yolo_off' });
    const [q] = r.questions.open('m1');
    expect(q?.key).toBe(`land_yolo_accepted:${r.goalId}:1`);
    expect(q?.options.map((o) => o.label)).toEqual(['Land', 'Leave']);
    expect(q?.parked).toBe(false);

    // Unanswered: a second pass asks nothing new.
    await r.land();
    expect(r.questionRows()).toHaveLength(1);
    expect(r.merged()).toBe(false);
  });

  it('"Land" writes a person\'s accept for that attempt, and the merge goes through in the same pass', async () => {
    const r = rig();
    await r.land();
    const [q] = r.questions.open('m1');
    if (q === undefined) throw new Error('no question');
    expect(
      await r.questions.decide({ questionId: q.id, option: 0, actor: 'web:admin' }),
    ).toMatchObject({ ok: true, kind: 'answered' });

    const after = await r.land();
    expect(after.blocked).toBeUndefined();
    expect(r.merged()).toBe(true);
    expect(r.personAccepts()).toEqual([
      expect.objectContaining({ attemptN: 1, decidedBy: 'web:admin', via: 'web' }),
    ]);
    expect(r.questionRows()).toHaveLength(1);
  });

  it('"Leave" writes nothing and lands nothing; it is not asked again', async () => {
    const r = rig();
    await r.land();
    const [q] = r.questions.open('m1');
    if (q === undefined) throw new Error('no question');
    await r.questions.decide({ questionId: q.id, option: 1, actor: 'cli' });

    const after = await r.land();
    expect(after.blocked).toEqual({ goalId: r.goalId, code: 'yolo_off' });
    expect(r.merged()).toBe(false);
    expect(r.personAccepts()).toEqual([]);
    expect(r.questionRows()).toHaveLength(1);
  });

  it("with YOLO on there is no question: whether it lands is the mission's own accept rule alone", async () => {
    // This attempt has no stored verdict, so `autoAcceptedAt` refuses it; the refusal is NOT `yolo_off`.
    const r = rig({ yolo: true });
    const out = await r.land();
    expect(out.blocked?.code).not.toBe('yolo_off');
    expect(r.questionRows()).toEqual([]);
    expect(r.personAccepts()).toEqual([]);
  });
});
